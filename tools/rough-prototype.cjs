#!/usr/bin/env node
// Offline prototype for rough-trace (dictionary) recognition. See
// docs/05-rough-recognition.md. NOT wired into the app.
//
// Scoring follows the SHARK2 multi-channel idea at small scale:
//   - location channel: mean distance between arc-length-resampled trace
//     and the ideal key-center polyline of the candidate spelling
//   - shape channel: same after centering/scaling both point sets
//   - start/end channel: distance of first/last points
//   - path-length ratio, a small frequency prior, and a dwell feature
//     for doubled letters (kk/nn have identical geometry to k/n, so the
//     time spent near the doubled key is the only signal)
//   - optional hybrid channel: edit distance to the deterministic
//     decoder's finalText, when available
// Lower score is better. Spelling variants (shi/si, chi/ti, tsu/tu,
// fu/hu, ji/zi, sha/sya, cha/tya, ja/jya, ou/oo, nn/n) are generated
// from the canonical dictionary spelling; the candidate identity is the
// canonical spelling, the best variant only shapes the template.
//
// Usage:
//   node tools/rough-prototype.cjs <traces.jsonl> \
//       --labels tesuto:15,gakkou:14,...   (intended label blocks)
// Prints top-1/top-3 accuracy for geometry-only and hybrid scoring,
// plus the deterministic decoder's exact-match rate on the same labels.
// Trace files are user data: never commit them.
"use strict";
const fs = require("fs");
const path = require("path");
const logic = require(path.join(__dirname, "..", "NazoriLogic.js"));

const CENTERS = {};
for (const k of logic.KEYS) if (k.type === "letter") CENTERS[k.id] = { x: k.cx, y: k.cy };

const DICT = JSON.parse(
  fs.readFileSync(path.join(__dirname, "rough-dictionary.json"), "utf8")).entries
  .map(([word, weight]) => ({ word, weight }));

const VARIANTS = [
  [/shi/g, "si"], [/chi/g, "ti"], [/tsu/g, "tu"], [/fu/g, "hu"],
  [/ji/g, "zi"], [/sha/g, "sya"], [/shu/g, "syu"], [/sho/g, "syo"],
  [/cha/g, "tya"], [/chu/g, "tyu"], [/cho/g, "tyo"],
  [/ja/g, "jya"], [/ju/g, "jyu"], [/jo/g, "jyo"],
  [/ou/g, "oo"], [/nn(?=[bcdfghjklmpqrstvwxyz])/g, "n"]
];

function spellingVariants(word) {
  const out = new Set([word]);
  for (const [re, rep] of VARIANTS) {
    for (const w of [...out]) {
      out.add(w.replace(re, rep)); // all occurrences
      // ...and each single occurrence (toukyou -> tookyou / toukyoo)
      let m;
      const scan = new RegExp(re.source, "g");
      while ((m = scan.exec(w)) !== null)
        out.add(w.slice(0, m.index) + rep + w.slice(m.index + m[0].length));
    }
  }
  return [...out];
}

function templatePoints(spelling) {
  const pts = [];
  for (const ch of spelling) {
    const c = CENTERS[ch];
    if (!c) return null;
    pts.push(c);
  }
  return pts;
}

function pathLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++)
    L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return L;
}

// Resample a polyline to n arc-length-equidistant points.
function resample(pts, n) {
  const total = pathLength(pts);
  if (total === 0) return Array.from({ length: n }, () => ({ ...pts[0] }));
  const out = [{ ...pts[0] }];
  let acc = 0, seg = 1, prev = pts[0];
  const step = total / (n - 1);
  let target = step;
  while (out.length < n - 1 && seg < pts.length) {
    const cur = pts[seg];
    const d = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    if (acc + d >= target && d > 0) {
      const f = (target - acc) / d;
      out.push({ x: prev.x + (cur.x - prev.x) * f, y: prev.y + (cur.y - prev.y) * f });
      target += step;
    } else {
      acc += d; prev = cur; seg++;
    }
  }
  while (out.length < n) out.push({ ...pts[pts.length - 1] });
  return out;
}

function meanDist(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
  return s / a.length;
}

function normalized(pts) {
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  const scale = Math.sqrt(pts.reduce(
    (s, p) => s + (p.x - cx) ** 2 + (p.y - cy) ** 2, 0) / pts.length) || 1;
  return pts.map(p => ({ x: (p.x - cx) / scale, y: (p.y - cy) / scale }));
}

// Milliseconds spent within radius of a key center (dwell evidence for
// doubled letters). Duplicate heartbeat samples are fine: time is real.
function dwellNear(samples, center, radius) {
  let ms = 0;
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    if (Math.hypot(s.x - center.x, s.y - center.y) <= radius)
      ms += Math.min(s.t - samples[i - 1].t, 50);
  }
  return ms;
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

const N = 64;
const WEIGHTS = {
  location: 1.0, shape: 0.35, startEnd: 0.5, lengthRatio: 0.25,
  freq: 0.03, perChar: 0.008, dwellBonus: 0.18, hybridEdit: 0.10
};

function prepareTrace(samples) {
  const pts = samples.map(s => ({ x: s.x, y: s.y }));
  const rs = resample(pts, N);
  return { samples, pts, rs, norm: normalized(rs), length: pathLength(pts),
           start: pts[0], end: pts[pts.length - 1] };
}

function scoreCandidate(trace, entry, deterministicText) {
  let best = null;
  for (const spelling of spellingVariants(entry.word)) {
    const tpl = templatePoints(spelling);
    if (!tpl) continue;
    const rs = resample(tpl, N);
    const location = meanDist(trace.rs, rs);
    const shape = meanDist(trace.norm, normalized(rs));
    const startEnd = (Math.hypot(trace.start.x - tpl[0].x, trace.start.y - tpl[0].y) +
      Math.hypot(trace.end.x - tpl[tpl.length - 1].x,
                 trace.end.y - tpl[tpl.length - 1].y)) / 2;
    const tplLen = pathLength(tpl);
    const lengthRatio = Math.abs(Math.log((trace.length + 0.1) / (tplLen + 0.1)));
    let dwell = 0;
    for (let i = 1; i < spelling.length; i++) {
      if (spelling[i] === spelling[i - 1])
        dwell += Math.min(dwellNear(trace.samples, CENTERS[spelling[i]], 0.55), 450) / 450;
    }
    const base = WEIGHTS.location * location + WEIGHTS.shape * shape +
      WEIGHTS.startEnd * startEnd + WEIGHTS.lengthRatio * lengthRatio +
      WEIGHTS.perChar * spelling.length - WEIGHTS.freq * entry.weight -
      WEIGHTS.dwellBonus * dwell;
    const hybrid = deterministicText
      ? base + WEIGHTS.hybridEdit * editDistance(deterministicText, spelling)
      : base;
    if (!best || hybrid < best.hybrid)
      best = { word: entry.word, spelling, base, hybrid, location, shape, startEnd };
  }
  return best;
}

function rank(trace, deterministicText, dict) {
  return (dict || DICT)
    .map(e => scoreCandidate(trace, e, deterministicText))
    .filter(Boolean)
    .sort((a, b) => a.hybrid - b.hybrid);
}

function rankGeometryOnly(trace, dict) {
  return (dict || DICT)
    .map(e => scoreCandidate(trace, e, null))
    .filter(Boolean)
    .sort((a, b) => a.base - b.base);
}

function main(argv) {
  const file = argv[2];
  const labelArg = argv.find(a => a.startsWith("--labels=")) ||
    (argv.includes("--labels") ? "--labels=" + argv[argv.indexOf("--labels") + 1] : null);
  if (!file || !labelArg) {
    console.error("usage: rough-prototype.cjs <traces.jsonl> --labels word:count,...");
    process.exit(2);
  }
  const labels = [];
  for (const part of labelArg.slice("--labels=".length).split(",")) {
    const [word, count] = part.split(":");
    for (let i = 0; i < Number(count); i++) labels.push(word);
  }
  const rows = fs.readFileSync(file, "utf8").trim().split("\n").map(l => JSON.parse(l));
  if (rows.length !== labels.length) {
    console.error(`label count ${labels.length} != trace count ${rows.length}`);
    process.exit(2);
  }
  const stats = { det: 0, geo1: 0, geo3: 0, hyb1: 0, hyb3: 0 };
  const perWord = {};
  rows.forEach((row, i) => {
    const label = labels[i];
    const trace = prepareTrace(row.samples);
    const geo = rankGeometryOnly(trace);
    const hyb = rank(trace, row.result.finalText);
    const det = row.result.finalText === label;
    const g1 = geo[0].word === label, g3 = geo.slice(0, 3).some(c => c.word === label);
    const h1 = hyb[0].word === label, h3 = hyb.slice(0, 3).some(c => c.word === label);
    stats.det += det; stats.geo1 += g1; stats.geo3 += g3; stats.hyb1 += h1; stats.hyb3 += h3;
    perWord[label] = perWord[label] || { n: 0, det: 0, geo1: 0, hyb1: 0 };
    perWord[label].n++; perWord[label].det += det;
    perWord[label].geo1 += g1; perWord[label].hyb1 += h1;
    if (!h1) console.log(`miss #${i} label=${label} det=${row.result.finalText} ` +
      `geoTop=${geo.slice(0, 3).map(c => c.word).join("/")} ` +
      `hybTop=${hyb.slice(0, 3).map(c => c.word).join("/")}`);
  });
  const n = rows.length, pct = x => `${x}/${n} (${(100 * x / n).toFixed(1)}%)`;
  console.log(`dictionary entries: ${DICT.length}`);
  console.log(`deterministic exact : ${pct(stats.det)}`);
  console.log(`geometry top1/top3  : ${pct(stats.geo1)} / ${pct(stats.geo3)}`);
  console.log(`hybrid   top1/top3  : ${pct(stats.hyb1)} / ${pct(stats.hyb3)}`);
  for (const [w, s] of Object.entries(perWord))
    console.log(`  ${w}: n=${s.n} det=${s.det} geo1=${s.geo1} hyb1=${s.hyb1}`);
}

if (require.main === module) main(process.argv);
module.exports = { spellingVariants, resample, prepareTrace, rank, rankGeometryOnly, DICT, WEIGHTS };

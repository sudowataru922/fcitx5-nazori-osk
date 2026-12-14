// Rough-trace (dictionary) recognition core for accuracy mode.
// See docs/05-rough-recognition.md for the research and evaluation.
//
// SHARK2-style multi-channel scoring: the trace and each candidate's
// ideal key-center polyline are arc-length resampled, then compared on
// location (absolute), shape (centered/scaled), start/end distance and
// path-length ratio, plus a frequency prior from the dictionary cost, a
// dwell feature for doubled letters (kk/nn share geometry with k/n),
// and a small hybrid term: edit distance to the deterministic decoder's
// output. Lower score is better.
//
// Candidate identity is the canonical romaji spelling (what gets sent);
// spelling variants (shi/si, chi/ti, tsu/tu, fu/hu, ji/zi, sha/sya,
// cha/tya, ja/jya, ou/oo, ei/ee, n/nn, cch/tch) only shape the template,
// so tracing "konnitiha" still sends "konnichiha".
//
// Pruning for dictionary scale (tens of thousands of entries): entries
// are indexed by possible first/last letters; a query keeps entries
// whose first letter is near the trace start and last letter near the
// trace end, ranks those by a cheap start/end+length score, and runs
// the full resampled comparison only on the top few hundred.
//
// Plain JS module like NazoriLogic.js: QML imports it, Node requires it
// (export guard at the bottom). Coordinates are key units, times ms.

var ROUGH_PARAMS = {
    resamplePoints: 32,
    startRadius: 1.4,      // first-letter pruning radius (key units)
    endRadius: 1.6,        // last-letter pruning radius
    stage1Keep: 100,       // entries that get the full comparison
    marginThreshold: 0.18, // below this top1-top2 gap, ask the user
    maxScore: 1.15,        // above this top1 score, treat as unknown word
    weights: {
        location: 1.0, shape: 0.35, startEnd: 0.5, lengthRatio: 0.25,
        freq: 0.06, perChar: 0.008, dwellBonus: 0.18, hybridEdit: 0.15
    }
};

// Key centers matching NazoriLogic.LETTER_ROWS; callers may pass their
// own centers map (letter -> {x, y}) to createScorer.
var DEFAULT_CENTERS = (function () {
    var rows = [
        { letters: "qwertyuiop", offset: 0 },
        { letters: "asdfghjkl", offset: 0.5 },
        { letters: "zxcvbnm", offset: 1.0 }
    ];
    var centers = {};
    for (var r = 0; r < rows.length; ++r)
        for (var c = 0; c < rows[r].letters.length; ++c)
            centers[rows[r].letters[c]] = {
                x: rows[r].offset + c + 0.5, y: r + 0.5
            };
    return centers;
})();

// ---------------------------------------------------------------------------
// Spelling variants
// ---------------------------------------------------------------------------

var VARIANT_RULES = [
    [/shi/g, "si"], [/si/g, "shi"],
    [/chi/g, "ti"], [/ti/g, "chi"],
    [/tsu/g, "tu"], [/tu/g, "tsu"],
    [/fu/g, "hu"], [/hu/g, "fu"],
    [/ji/g, "zi"], [/zi/g, "ji"],
    [/sha/g, "sya"], [/sya/g, "sha"],
    [/shu/g, "syu"], [/syu/g, "shu"],
    [/sho/g, "syo"], [/syo/g, "sho"],
    [/cha/g, "tya"], [/tya/g, "cha"],
    [/chu/g, "tyu"], [/tyu/g, "chu"],
    [/cho/g, "tyo"], [/tyo/g, "cho"],
    [/ja/g, "jya"], [/jya/g, "ja"],
    [/ju/g, "jyu"], [/jyu/g, "ju"],
    [/jo/g, "jyo"], [/jyo/g, "jo"],
    [/ou/g, "oo"], [/oo/g, "ou"],
    [/ei/g, "ee"], [/ee/g, "ei"],
    [/cch/g, "tch"], [/tch/g, "cch"],
    // Moraic n: shinbun/shinnbun, sumimasen/sumimasenn. Single n before
    // a vowel or y is a different syllable (na/nya), never a variant.
    [/nn(?=[bcdfghjklmpqrstvwxyz]|$)/g, "n"],
    [/n(?=[bcdfghjklmpqrstvwxyz]|$)/g, "nn"]
];

function spellingVariants(word) {
    var seen = {};
    var out = [word];
    seen[word] = true;
    for (var r = 0; r < VARIANT_RULES.length; ++r) {
        var re = VARIANT_RULES[r][0], rep = VARIANT_RULES[r][1];
        var snapshot = out.slice();
        for (var i = 0; i < snapshot.length; ++i) {
            var w = snapshot[i];
            var all = w.replace(re, rep);
            if (!seen[all]) { seen[all] = true; out.push(all); }
            // Each single occurrence too (toukyou -> tookyou / toukyoo).
            var scan = new RegExp(re.source, "g");
            var m;
            while ((m = scan.exec(w)) !== null) {
                var one = w.slice(0, m.index) + rep
                        + w.slice(m.index + m[0].length);
                if (!seen[one]) { seen[one] = true; out.push(one); }
                if (out.length >= 24) return out;
            }
        }
        if (out.length >= 24) break;
    }
    return out;
}

// ---------------------------------------------------------------------------
// Romaji -> kana (display only; candidate bar and preview)
// ---------------------------------------------------------------------------

var KANA_SYLLABLES = {
    a: "あ", i: "い", u: "う", e: "え", o: "お",
    ka: "か", ki: "き", ku: "く", ke: "け", ko: "こ",
    sa: "さ", shi: "し", si: "し", su: "す", se: "せ", so: "そ",
    ta: "た", chi: "ち", ti: "ち", tsu: "つ", tu: "つ", te: "て", to: "と",
    na: "な", ni: "に", nu: "ぬ", ne: "ね", no: "の",
    ha: "は", hi: "ひ", fu: "ふ", hu: "ふ", he: "へ", ho: "ほ",
    ma: "ま", mi: "み", mu: "む", me: "め", mo: "も",
    ya: "や", yu: "ゆ", yo: "よ",
    ra: "ら", ri: "り", ru: "る", re: "れ", ro: "ろ",
    wa: "わ", wi: "うぃ", we: "うぇ", wo: "を",
    ga: "が", gi: "ぎ", gu: "ぐ", ge: "げ", go: "ご",
    za: "ざ", ji: "じ", zi: "じ", zu: "ず", ze: "ぜ", zo: "ぞ",
    da: "だ", di: "ぢ", du: "づ", de: "で", do: "ど",
    ba: "ば", bi: "び", bu: "ぶ", be: "べ", bo: "ぼ",
    pa: "ぱ", pi: "ぴ", pu: "ぷ", pe: "ぺ", po: "ぽ",
    kya: "きゃ", kyu: "きゅ", kyo: "きょ",
    sha: "しゃ", shu: "しゅ", sho: "しょ",
    sya: "しゃ", syu: "しゅ", syo: "しょ",
    cha: "ちゃ", chu: "ちゅ", cho: "ちょ",
    tya: "ちゃ", tyu: "ちゅ", tyo: "ちょ",
    nya: "にゃ", nyu: "にゅ", nyo: "にょ",
    hya: "ひゃ", hyu: "ひゅ", hyo: "ひょ",
    mya: "みゃ", myu: "みゅ", myo: "みょ",
    rya: "りゃ", ryu: "りゅ", ryo: "りょ",
    gya: "ぎゃ", gyu: "ぎゅ", gyo: "ぎょ",
    ja: "じゃ", ju: "じゅ", jo: "じょ",
    jya: "じゃ", jyu: "じゅ", jyo: "じょ",
    zya: "じゃ", zyu: "じゅ", zyo: "じょ",
    bya: "びゃ", byu: "びゅ", byo: "びょ",
    pya: "ぴゃ", pyu: "ぴゅ", pyo: "ぴょ",
    she: "しぇ", che: "ちぇ", je: "じぇ",
    thi: "てぃ", dhi: "でぃ",
    fa: "ふぁ", fi: "ふぃ", fe: "ふぇ", fo: "ふぉ",
    va: "ゔぁ", vi: "ゔぃ", vu: "ゔ", ve: "ゔぇ", vo: "ゔぉ",
    xa: "ぁ", xi: "ぃ", xu: "ぅ", xe: "ぇ", xo: "ぉ",
    la: "ぁ", li: "ぃ", lu: "ぅ", le: "ぇ", lo: "ぉ",
    xtu: "っ", xtsu: "っ", ltu: "っ", ltsu: "っ",
    xya: "ゃ", xyu: "ゅ", xyo: "ょ", lya: "ゃ", lyu: "ゅ", lyo: "ょ"
};

function romajiToKana(text) {
    var s = String(text == null ? "" : text);
    var out = "";
    var i = 0;
    while (i < s.length) {
        var ch = s[i];
        if (ch === "-") { out += "ー"; i += 1; continue; }
        if (ch === "n") {
            var next = i + 1 < s.length ? s[i + 1] : "";
            if (next === "n") { out += "ん"; i += 1; continue; }
            if (!next || "aiueoy".indexOf(next) < 0) {
                out += "ん"; i += 1; continue;
            }
        }
        // Sokuon: doubled consonant, or tch (matcha).
        if (i + 1 < s.length && ch === s[i + 1]
                && "aiueon".indexOf(ch) < 0) {
            out += "っ"; i += 1; continue;
        }
        if (s.substr(i, 3) === "tch") { out += "っ"; i += 1; continue; }
        var matched = false;
        for (var len = 4; len >= 1; --len) {
            var part = s.substr(i, len);
            if (KANA_SYLLABLES[part]) {
                out += KANA_SYLLABLES[part];
                i += len;
                matched = true;
                break;
            }
        }
        if (!matched) { out += ch; i += 1; }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function hypot2(dx, dy) { return Math.sqrt(dx * dx + dy * dy); }

function pathLength(pts) {
    var L = 0;
    for (var i = 1; i < pts.length; ++i) {
        var dx = pts[i].x - pts[i - 1].x, dy = pts[i].y - pts[i - 1].y;
        L += Math.sqrt(dx * dx + dy * dy);
    }
    return L;
}

// Resampled points are flat arrays [x0, y0, x1, y1, ...] to keep
// allocation low in the QML JS engine, where this runs per candidate.
function resampleFlat(pts, n) {
    var total = pathLength(pts);
    var out = [];
    var k;
    if (total === 0 || pts.length === 0) {
        var p = pts.length ? pts[0] : { x: 0, y: 0 };
        for (k = 0; k < n; ++k) out.push(p.x, p.y);
        return out;
    }
    out.push(pts[0].x, pts[0].y);
    var acc = 0, seg = 1, prev = pts[0];
    var step = total / (n - 1), target = step;
    while (out.length < (n - 1) * 2 && seg < pts.length) {
        var cur = pts[seg];
        var dx = cur.x - prev.x, dy = cur.y - prev.y;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (acc + d >= target && d > 0) {
            var f = (target - acc) / d;
            out.push(prev.x + dx * f, prev.y + dy * f);
            target += step;
        } else {
            acc += d; prev = cur; seg += 1;
        }
    }
    var last = pts[pts.length - 1];
    while (out.length < n * 2) out.push(last.x, last.y);
    return out;
}

function meanDistFlat(a, b) {
    var s = 0;
    for (var i = 0; i < a.length; i += 2) {
        var dx = a[i] - b[i], dy = a[i + 1] - b[i + 1];
        s += Math.sqrt(dx * dx + dy * dy);
    }
    return s / (a.length / 2);
}

function normalizedFlat(flat) {
    var n = flat.length / 2, cx = 0, cy = 0, i;
    for (i = 0; i < flat.length; i += 2) { cx += flat[i]; cy += flat[i + 1]; }
    cx /= n; cy /= n;
    var varSum = 0;
    for (i = 0; i < flat.length; i += 2) {
        var dx = flat[i] - cx, dy = flat[i + 1] - cy;
        varSum += dx * dx + dy * dy;
    }
    var scale = Math.sqrt(varSum / n) || 1;
    var out = new Array(flat.length);
    for (i = 0; i < flat.length; i += 2) {
        out[i] = (flat[i] - cx) / scale;
        out[i + 1] = (flat[i + 1] - cy) / scale;
    }
    return out;
}

function editDistance(a, b) {
    var prev = [], cur = [], i, j;
    for (j = 0; j <= b.length; ++j) prev.push(j);
    for (i = 1; i <= a.length; ++i) {
        cur[0] = i;
        for (j = 1; j <= b.length; ++j)
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        var tmp = prev; prev = cur; cur = tmp;
    }
    return prev[b.length];
}

// Frequency prior weight 0..5 from a Mozc cost (lower = more frequent).
function weightFromCost(cost) {
    var w = (6500 - cost) / 1100;
    return Math.max(0, Math.min(5, w));
}

// ---------------------------------------------------------------------------
// CandidateScorer
// ---------------------------------------------------------------------------

// entries: [[romaji, reading, cost], ...] or
//          [{word|romaji, reading, cost|weight}, ...]
// options: {centers, params} - params override ROUGH_PARAMS fields.
function createScorer(entries, options) {
    var opts = options || {};
    var centers = opts.centers || DEFAULT_CENTERS;
    var params = {};
    var k;
    for (k in ROUGH_PARAMS) params[k] = ROUGH_PARAMS[k];
    if (opts.params) for (k in opts.params) params[k] = opts.params[k];
    var W = params.weights;

    function buildVariant(spelling) {
        var pts = [], doubled = [];
        for (var i = 0; i < spelling.length; ++i) {
            var ch = spelling[i];
            if (ch === "-") continue;  // ー has no key of its own
            var c = centers[ch];
            if (!c) return null;
            pts.push(c);
            if (i > 0 && spelling[i - 1] === ch) doubled.push(ch);
        }
        if (pts.length < 2) return null;
        return { spelling: spelling, pts: pts,
                 length: pathLength(pts), doubled: doubled };
    }

    // Stage-1 summary of the canonical spelling: no point array, just
    // what the cheap score needs (keeps scorer creation fast in QML).
    function summarize(word) {
        var first = null, last = null, prev = null, length = 0, count = 0;
        for (var i = 0; i < word.length; ++i) {
            var ch = word[i];
            if (ch === "-") continue;
            var c = centers[ch];
            if (!c) return null;
            if (!first) first = c;
            if (prev) length += hypot2(c.x - prev.x, c.y - prev.y);
            prev = c; last = c; count += 1;
        }
        if (count < 2) return null;
        return { first: first, last: last,
                 logLength: Math.log(length + 0.1) };
    }

    var prepared = [];       // {word, reading, weight, canonical, lasts}
    var byFirstLast = {};    // "first|last" letter -> [entryIndex]
    (entries || []).forEach(function (raw) {
        var word, reading = "", weight;
        if (Array.isArray(raw)) {
            word = raw[0]; reading = raw[1] || "";
            weight = weightFromCost(raw[2] == null ? 5000 : raw[2]);
        } else {
            word = raw.word || raw.romaji;
            reading = raw.reading || "";
            weight = raw.weight != null ? raw.weight
                   : weightFromCost(raw.cost == null ? 5000 : raw.cost);
        }
        if (!word) return;
        // Only the canonical template is precomputed; spelling variants
        // are expanded lazily for the stage-2 shortlist (expanding all
        // variants for tens of thousands of entries takes seconds).
        // First/last letter sets still include variant possibilities so
        // pruning cannot drop an entry traced in a variant spelling.
        var canonical = summarize(word);
        if (!canonical) return;
        var firsts = {}, lasts = {};
        firsts[word[0]] = true;
        if (word.indexOf("chi") === 0) firsts["t"] = true;
        if (word.indexOf("ti") === 0) firsts["c"] = true;
        if (word.indexOf("fu") === 0) firsts["h"] = true;
        if (word.indexOf("hu") === 0) firsts["f"] = true;
        if (word.indexOf("ji") === 0) firsts["z"] = true;
        if (word.indexOf("zi") === 0) firsts["j"] = true;
        lasts[word[word.length - 1]] = true;
        if (/ou$/.test(word)) lasts["o"] = true;
        if (/oo$/.test(word)) lasts["u"] = true;
        if (/ei$/.test(word)) lasts["e"] = true;
        if (/ee$/.test(word)) lasts["i"] = true;
        var idx = prepared.length;
        prepared.push({
            word: word,
            reading: reading || romajiToKana(word),
            weight: weight, canonical: canonical, lasts: lasts
        });
        for (var f in firsts)
            for (var l in lasts) {
                var key = f + "|" + l;
                if (!byFirstLast[key]) byFirstLast[key] = [];
                byFirstLast[key].push(idx);
            }
    });

    function lettersNear(point, radius) {
        var out = [];
        for (var ch in centers) {
            var c = centers[ch];
            var dx = point.x - c.x, dy = point.y - c.y;
            if (Math.sqrt(dx * dx + dy * dy) <= radius) out.push(ch);
        }
        return out;
    }

    // Milliseconds spent near each key center, cached per letter. This is
    // the only signal separating kk from k (identical geometry).
    function dwellCache(samples) {
        var cache = {};
        return function (letter) {
            if (cache[letter] != null) return cache[letter];
            var center = centers[letter], ms = 0;
            for (var i = 1; i < samples.length; ++i) {
                var s = samples[i];
                var dx = s.x - center.x, dy = s.y - center.y;
                if (Math.sqrt(dx * dx + dy * dy) <= 0.55)
                    ms += Math.min(s.t - samples[i - 1].t, 50);
            }
            cache[letter] = ms;
            return ms;
        };
    }

    // Rank dictionary candidates for one trace.
    // samples: [{t, x, y}]; opts: {deterministic, limit}
    // Returns {candidates, margin, poolSize, scoredCount}. The
    // deterministic fallback candidate (fallback: true) is appended
    // after the dictionary candidates when it is not already among
    // them; margin is the dictionary top1-top2 gap (Infinity if <2).
    function rank(samples, rankOpts) {
        var ro = rankOpts || {};
        var limit = ro.limit || 5;
        // Preview ranking (while tracing) uses a smaller shortlist and
        // coarser resampling so it stays cheap in the QML JS engine.
        var stage1Keep = ro.preview ? 60 : params.stage1Keep;
        var resamplePoints = ro.preview ? 24 : params.resamplePoints;
        var deterministic = ro.deterministic || "";
        if (!samples || samples.length < 2)
            return { candidates: [], margin: Infinity,
                     poolSize: 0, scoredCount: 0 };
        var pts = samples.map(function (s) { return { x: s.x, y: s.y }; });
        var start = pts[0], end = pts[pts.length - 1];
        var traceLength = pathLength(pts);
        var dwellNear = dwellCache(samples);

        // Stage 1: prune by first/last letter, cheap score.
        var firstLetters = lettersNear(start, params.startRadius);
        var lastSet = {};
        lettersNear(end, params.endRadius).forEach(function (ch) {
            lastSet[ch] = true;
        });
        var traceLogLength = Math.log(traceLength + 0.1);
        function cheapScore(entry) {
            var v = entry.canonical;
            var startEnd = (hypot2(start.x - v.first.x, start.y - v.first.y)
                + hypot2(end.x - v.last.x, end.y - v.last.y)) / 2;
            return W.startEnd * startEnd
                + W.lengthRatio * Math.abs(traceLogLength - v.logLength)
                + W.perChar * entry.word.length
                - W.freq * entry.weight;
        }
        var pool = [];
        var inPool = {};
        function consider(idx) {
            if (inPool[idx]) return;
            inPool[idx] = true;
            pool.push({ idx: idx, cheap: cheapScore(prepared[idx]) });
        }
        function considerBuckets(firsts, lasts) {
            firsts.forEach(function (f) {
                lasts.forEach(function (l) {
                    (byFirstLast[f + "|" + l] || []).forEach(consider);
                });
            });
        }
        var lastLetters = [];
        for (var ll in lastSet) lastLetters.push(ll);
        considerBuckets(firstLetters, lastLetters);
        // Truncated traces can end near a consonant key, far from every
        // plausible last letter (Japanese words end in a vowel or n):
        // then accept any vowel/n ending instead of no candidates.
        if (pool.length < 20)
            considerBuckets(firstLetters, ["a", "i", "u", "e", "o", "n"]);
        if (pool.length < 20) {
            var nearest = null, nearestD = Infinity;
            for (var ch in centers) {
                var c = centers[ch];
                var d = hypot2(start.x - c.x, start.y - c.y);
                if (d < nearestD) { nearestD = d; nearest = ch; }
            }
            considerBuckets([nearest],
                            "abcdefghijklmnopqrstuvwxyz".split(""));
        }
        pool.sort(function (a, b) { return a.cheap - b.cheap; });
        var stage2 = pool.slice(0, stage1Keep);

        // Stage 2: full multi-channel comparison.
        var n = resamplePoints;
        var traceRs = resampleFlat(pts, n);
        var traceNorm = normalizedFlat(traceRs);
        var scored = [];
        stage2.forEach(function (item) {
            var entry = prepared[item.idx];
            var best = null;
            if (!entry.variantCache) {
                entry.variantCache = [];
                spellingVariants(entry.word).forEach(function (spelling) {
                    var built = buildVariant(spelling);
                    if (built) entry.variantCache.push(built);
                });
            }
            entry.variantCache.forEach(function (v) {
                var rs = resampleFlat(v.pts, n);
                var location = meanDistFlat(traceRs, rs);
                var shape = meanDistFlat(traceNorm, normalizedFlat(rs));
                var first = v.pts[0], last = v.pts[v.pts.length - 1];
                var startEnd = (hypot2(start.x - first.x, start.y - first.y)
                    + hypot2(end.x - last.x, end.y - last.y)) / 2;
                var lengthRatio = Math.abs(Math.log(
                    (traceLength + 0.1) / (v.length + 0.1)));
                var dwell = 0;
                v.doubled.forEach(function (letter) {
                    dwell += Math.min(dwellNear(letter), 450) / 450;
                });
                var score = W.location * location + W.shape * shape
                    + W.startEnd * startEnd
                    + W.lengthRatio * lengthRatio
                    + W.perChar * v.spelling.length
                    - W.freq * entry.weight
                    - W.dwellBonus * dwell;
                if (!best || score < best.score)
                    best = { word: entry.word, reading: entry.reading,
                             spelling: v.spelling, score: score,
                             fallback: false };
            });
            if (best && deterministic) {
                // Hybrid term once per entry (edit distance is the
                // expensive part in QML): canonical spelling and the
                // best-geometry variant, whichever is closer.
                best.score += W.hybridEdit * Math.min(
                    editDistance(deterministic, entry.word),
                    editDistance(deterministic, best.spelling));
            }
            if (best) scored.push(best);
        });
        scored.sort(function (a, b) { return a.score - b.score; });
        var margin = scored.length >= 2
            ? scored[1].score - scored[0].score : Infinity;
        var candidates = scored.slice(0, limit);
        if (deterministic
                && !candidates.some(function (c) {
                       return c.word === deterministic; })) {
            candidates.push({
                word: deterministic, reading: romajiToKana(deterministic),
                spelling: deterministic,
                score: candidates.length
                    ? candidates[candidates.length - 1].score : 0,
                fallback: true
            });
        }
        return { candidates: candidates, margin: margin,
                 poolSize: pool.length, scoredCount: scored.length };
    }

    // Decide what accuracy mode does with a finished trace:
    //   send     - confident top candidate; send it immediately
    //   choose   - margin too small (or unknown word): show candidate bar
    //   fallback - no dictionary candidate at all: send deterministic
    function decide(samples, decideOpts) {
        var result = rank(samples, decideOpts);
        var dict = result.candidates.filter(function (c) {
            return !c.fallback;
        });
        if (!dict.length)
            return { action: "fallback", candidates: result.candidates,
                     margin: result.margin, poolSize: result.poolSize };
        var top = dict[0];
        if (top.score > params.maxScore) {
            // Unknown word: deterministic output first in the bar.
            var reordered = result.candidates.slice().sort(function (a, b) {
                return (b.fallback ? 1 : 0) - (a.fallback ? 1 : 0);
            });
            return { action: "choose", candidates: reordered,
                     margin: result.margin, poolSize: result.poolSize,
                     unknown: true };
        }
        if (result.margin < params.marginThreshold)
            return { action: "choose", candidates: result.candidates,
                     margin: result.margin, poolSize: result.poolSize };
        return { action: "send", candidate: top,
                 candidates: result.candidates, margin: result.margin,
                 poolSize: result.poolSize };
    }

    return {
        rank: rank,
        decide: decide,
        entryCount: prepared.length,
        params: params
    };
}

if (typeof module !== "undefined") {
    module.exports = {
        ROUGH_PARAMS: ROUGH_PARAMS,
        DEFAULT_CENTERS: DEFAULT_CENTERS,
        spellingVariants: spellingVariants,
        romajiToKana: romajiToKana,
        weightFromCost: weightFromCost,
        createScorer: createScorer
    };
}

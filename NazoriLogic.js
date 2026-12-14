// Nazori (glide/tracing) input logic core, separated from the QML view so it
// can be unit-tested with Node (tests/) and reused by the future rough-trace
// recognition phase. No .pragma library line: QML imports this as a plain JS
// module and Node requires it as CommonJS (see the export guard at the
// bottom), mirroring KanaLogic.js in fcitx5-flick-osk.
//
// Contents, in order:
//   1. Params      - decoder constants, sensitivity presets, send modes
//   2. LayoutModel - QWERTY layout in normalized key units + validation
//   3. RomajiCheck - display-only romaji plausibility check (never rewrites)
//   4. TraceDecoder- streaming deterministic decoder (dwell / deceleration /
//                    direction change), with a pending (unsent) region that
//                    can still be revised, candidate list with scores, and
//                    an immutable sent region. The candidate/pending shape
//                    is the seam where dictionary scoring plugs in later.
//
// Coordinates are in key units: one key is 1x1, the board is BOARD.width x
// BOARD.height. The UI scales x and y independently to the window size, so
// distances here are anisotropic on screen; thresholds are tuned in these
// units. Times are milliseconds. Samples are {t, x, y} plus optional
// {device, cancelZone}.


// ---------------------------------------------------------------------------
// 1. Params
// ---------------------------------------------------------------------------

// Initial values from docs/02-specification.md section 5.3. All decoder
// thresholds live here; presets override subsets of them.
var DEFAULT_PARAMS = {
    tapMaxMs: 200,          // press shorter than this (and barely moving) = tap
    tapMaxMove: 0.5,        // key units
    dwellMs: 90,            // still time inside a key that confirms it
    stillSpeed: 2.0,        // key units/sec; below this counts as "still"
    repeatMs: 250,          // extra still time per same-key repeat (kk, nn)
    turnDeg: 60,            // direction change that confirms a waypoint key
    tentativeTurnDeg: 35,   // weaker turn: keep as tentative pending entry
    decelRatio: 0.5,        // min speed <= ratio * surrounding speed = decel
    decelAbsSpeed: 5.0,     // ...and min speed must be below this absolute cap
                            // (windowed speed; see speedWindowMs)
    centerDist: 0.35,       // closest approach to key center for turn/decel
    minStayMs: 30,          // shortest stay that turn/decel can confirm
    cooldownMs: 120,        // same-key re-confirmation suppression window
    hysteresis: 0.1,        // key rect expansion while staying in a key
    gapGraceMs: 80,         // brief gap/aux crossing before a stay is closed
    smoothWindow: 3,        // moving-average window for sample positions
    speedWindowMs: 30,      // velocity is displacement over this window, so
                            // duplicate heartbeat samples (the UI pushes the
                            // last position every 20ms) cannot fake a stop
    cancelY: -0.6           // y above this (key units) is the cancel zone
};

var PRESETS = {
    // Fewer false pickups; the finger must stop / turn more clearly.
    careful: {
        dwellMs: 120, stillSpeed: 1.2, turnDeg: 75, tentativeTurnDeg: 45,
        decelRatio: 0.4, decelAbsSpeed: 4.0, centerDist: 0.30
    },
    standard: {},
    // Faster tracing; weaker dwell/turn evidence is enough.
    fast: {
        dwellMs: 60, stillSpeed: 3.0, turnDeg: 45, tentativeTurnDeg: 28,
        decelRatio: 0.65, decelAbsSpeed: 6.5, centerDist: 0.45
    }
};

// How eagerly confirmed keys are sent. holdKeys = how many of the most
// recent confirmed keys stay in the pending (revisable) region.
var SEND_MODES = {
    immediate: { holdKeys: 0 },
    standard: { holdKeys: 1 },
    accuracy: { holdKeys: 3 }
};

function resolveParams(preset, overrides) {
    var params = {};
    var k;
    for (k in DEFAULT_PARAMS) params[k] = DEFAULT_PARAMS[k];
    var base = null;
    if (typeof preset === "string") base = PRESETS[preset] || null;
    else if (preset && typeof preset === "object") base = preset;
    if (base) for (k in base) params[k] = base[k];
    if (overrides) for (k in overrides) params[k] = overrides[k];
    return params;
}

// ---------------------------------------------------------------------------
// 2. LayoutModel
// ---------------------------------------------------------------------------

var BOARD = { width: 10.5, height: 4 };
var KEY_W = 0.92;
var KEY_H = 0.92;

var LETTER_ROWS = [
    { letters: "qwertyuiop", offset: 0 },
    { letters: "asdfghjkl", offset: 0.5 },
    { letters: "zxcvbnm", offset: 1.0 }
];

function letterKey(ch, row, col, offset) {
    var cx = offset + col + 0.5;
    var cy = row + 0.5;
    return {
        id: ch, type: "letter", label: ch, row: row, col: col,
        cx: cx, cy: cy,
        x: cx - KEY_W / 2, y: cy - KEY_H / 2, w: KEY_W, h: KEY_H,
        traceable: true, accessibleName: ch
    };
}

function auxKey(id, label, action, type, x, y, w) {
    return {
        id: id, type: type, label: label, action: action,
        row: Math.floor(y), col: -1,
        cx: x + w / 2, cy: y + 0.5,
        x: x, y: y + (1 - KEY_H) / 2, w: w, h: KEY_H,
        traceable: false, accessibleName: label
    };
}

function buildKeys() {
    var keys = [];
    for (var r = 0; r < LETTER_ROWS.length; ++r) {
        var row = LETTER_ROWS[r];
        for (var c = 0; c < row.letters.length; ++c)
            keys.push(letterKey(row.letters[c], r, c, row.offset));
    }
    // Auxiliary keys follow docs/02-specification.md section 2.1. They are
    // tap-only; a trace crossing them must not trigger them.
    keys.push(auxKey("symbol", "記号", "symbol-layer", "layer", 0.04, 2, 0.92));
    keys.push(auxKey("backspace", "⌫", "backspace", "utility", 8.1, 2, 2.3));
    keys.push(auxKey("eisu", "英数/かな", "eisu", "utility", 0.04, 3, 1.92));
    keys.push(auxKey("space", "変換/空白", "space", "utility", 2.1, 3, 5.3));
    keys.push(auxKey("enter", "確定/改行", "enter", "utility", 7.54, 3, 2.92));
    return keys;
}

var KEYS = buildKeys();

var keyById = {};
KEYS.forEach(function (k) { keyById[k.id] = k; });

function keyAt(x, y, keys) {
    var list = keys || KEYS;
    for (var i = 0; i < list.length; ++i) {
        var k = list[i];
        if (x >= k.x && x < k.x + k.w && y >= k.y && y < k.y + k.h)
            return k;
    }
    return null;
}

function rectsOverlap(a, b) {
    return a.x < b.x + b.w && b.x < a.x + a.w &&
           a.y < b.y + b.h && b.y < a.y + a.h;
}

// Returns a list of human-readable problems; empty means the layout is valid.
function validateLayout(keys) {
    var list = keys || KEYS;
    var errors = [];
    var seen = {};
    var letters = {};
    for (var i = 0; i < list.length; ++i) {
        var k = list[i];
        if (!k.id) errors.push("key without id at index " + i);
        else if (seen[k.id]) errors.push("duplicate key id: " + k.id);
        seen[k.id] = true;
        if (k.type === "letter") {
            if (!/^[a-z]$/.test(k.id))
                errors.push("letter key with non-letter id: " + k.id);
            if (letters[k.id]) errors.push("duplicate letter: " + k.id);
            letters[k.id] = true;
            if (!k.traceable)
                errors.push("letter key not traceable: " + k.id);
        } else {
            if (k.traceable)
                errors.push("auxiliary key must not be traceable: " + k.id);
            if (!k.action)
                errors.push("auxiliary key without action: " + k.id);
        }
        if (!(k.w > 0) || !(k.h > 0))
            errors.push("key with non-positive size: " + k.id);
        if (k.x < 0 || k.y < 0 ||
            k.x + k.w > BOARD.width || k.y + k.h > BOARD.height)
            errors.push("key outside board: " + k.id);
        for (var j = i + 1; j < list.length; ++j) {
            if (rectsOverlap(k, list[j]))
                errors.push("keys overlap: " + k.id + " / " + list[j].id);
        }
    }
    var alphabet = "abcdefghijklmnopqrstuvwxyz";
    for (var a = 0; a < alphabet.length; ++a) {
        if (!letters[alphabet[a]])
            errors.push("missing letter: " + alphabet[a]);
    }
    return errors;
}

// ---------------------------------------------------------------------------
// 3. RomajiCheck (display only; never rewrites the sequence)
// ---------------------------------------------------------------------------

// Checks whether a romaji sequence parses as Japanese syllables. Returns
// {text, ok, issues: [{index, severity: "warn"|"info", message}]}. A
// trailing incomplete syllable (e.g. "arigat" while still tracing) is
// "info", not a warning. Mozc accepts several spellings (shi/si, chi/ti,
// tsu/tu, fu/hu, ji/zi, nn/n); all are accepted here.
function checkRomaji(text) {
    var issues = [];
    var s = String(text == null ? "" : text);
    var vowels = "aeiou";
    function isVowel(ch) { return ch.length === 1 && vowels.indexOf(ch) >= 0; }
    var i = 0;
    while (i < s.length) {
        var ch = s[i];
        var next = i + 1 < s.length ? s[i + 1] : "";
        var next2 = i + 2 < s.length ? s[i + 2] : "";
        if (isVowel(ch) || ch === "-") { i += 1; continue; }
        if (!/^[a-z]$/.test(ch)) {
            issues.push({ index: i, severity: "warn",
                          message: "ローマ字以外の文字: " + ch });
            i += 1; continue;
        }
        if (ch === "n") {
            if (isVowel(next)) { i += 2; continue; }          // na ni nu ne no
            if (next === "y" && isVowel(next2)) { i += 3; continue; } // nya...
            i += 1; continue;                                  // moraic n / nn
        }
        if (ch === "x" || ch === "l") {
            // Small-kana prefix (xtu, lya, xa...): needs a syllable after it.
            if (next && !isVowel(next)) { i += 1; continue; }
            if (isVowel(next)) { i += 2; continue; }
            issues.push({ index: i, severity: "info",
                          message: "小書き指定の途中です" });
            i += 1; continue;
        }
        // Sokuon: doubled consonant (kk, tt, ss, pp, cc...).
        if (next === ch) { i += 1; continue; }
        // shi / chi / tsu style digraphs.
        if ((ch === "s" && next === "h") || (ch === "c" && next === "h") ||
            (ch === "t" && next === "s")) {
            if (isVowel(next2)) { i += 3; continue; }
            if (!next2) {
                issues.push({ index: i, severity: "info",
                              message: "音節の途中です" });
                i = s.length; continue;
            }
            issues.push({ index: i, severity: "warn",
                          message: "不自然な子音の並びです" });
            i += 1; continue;
        }
        if (isVowel(next)) { i += 2; continue; }              // ka, si, tu...
        if (next === "y" && isVowel(next2)) { i += 3; continue; } // kya, mya...
        if (!next || (next === "y" && !next2)) {
            issues.push({ index: i, severity: "info",
                          message: "音節の途中です" });
            i = s.length; continue;
        }
        issues.push({ index: i, severity: "warn",
                      message: "不自然な子音の並びです" });
        i += 1;
    }
    var ok = !issues.some(function (it) { return it.severity === "warn"; });
    return { text: s, ok: ok, issues: issues };
}

// ---------------------------------------------------------------------------
// 4. TraceDecoder
// ---------------------------------------------------------------------------

function dist(ax, ay, bx, by) {
    var dx = ax - bx, dy = ay - by;
    return Math.sqrt(dx * dx + dy * dy);
}

// Angle in degrees between vectors a and b; 0 when either is degenerate.
function angleDeg(ax, ay, bx, by) {
    var la = Math.sqrt(ax * ax + ay * ay);
    var lb = Math.sqrt(bx * bx + by * by);
    if (la < 1e-9 || lb < 1e-9) return 0;
    var cos = (ax * bx + ay * by) / (la * lb);
    cos = Math.max(-1, Math.min(1, cos));
    return Math.acos(cos) * 180 / Math.PI;
}

// options: {
//   preset: "careful"|"standard"|"fast" (default "standard"),
//   params: threshold overrides,
//   sendMode: "immediate"|"standard"|"accuracy" (default "standard"),
//   holdKeys: explicit pending size, overrides sendMode,
//   onEvent: function(event) called for every emitted event
// }
//
// Events: {type:"confirm", key, score, reason, tentative}
//         {type:"commit",  key, score, reason}   (sent; immutable)
//         {type:"revise",  index, from, to}       (pending only)
//         {type:"discard", key, reason}           (tentative dropped)
//         {type:"cancel",  discarded}             (pending dropped)
//         {type:"pending", sent, pending}         (snapshot after a change)
function createDecoder(options) {
    var opts = options || {};
    var params = resolveParams(opts.preset, opts.params);
    var holdKeys = typeof opts.holdKeys === "number" ? opts.holdKeys
        : (SEND_MODES[opts.sendMode] || SEND_MODES.standard).holdKeys;
    var onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;

    var sent = [];        // entries already committed; never revised
    var pending = [];     // confirmed/tentative entries not yet sent
    var started = false;
    var ended = false;
    var cancelled = false;
    var startT = 0, startX = 0, startY = 0, maxMove = 0;
    var rawWindow = [];   // recent raw positions for smoothing
    var posHistory = [];  // recent smoothed positions for windowed velocity
    var last = null;      // {t, x, y, vx, vy, speed} smoothed
    var stay = null;      // current key stay being tracked
    var inCancelZone = false;
    var lastConfirmT = -Infinity;
    var lastConfirmedKey = null;
    var sawStartKey = false;

    function emit(events, ev) {
        events.push(ev);
        if (onEvent) onEvent(ev);
    }
    function emitPending(events) {
        emit(events, { type: "pending", sent: sentText(), pending: pendingText() });
    }
    function sentText() {
        return sent.map(function (e) { return e.key; }).join("");
    }
    function pendingText() {
        return pending.map(function (e) { return e.key; }).join("");
    }

    // Nearest other letter key to a point; recorded as the alternative for
    // candidate generation (future dictionary scoring picks among these).
    function altKeyFor(x, y, excludeId) {
        var best = null, bestD = Infinity;
        KEYS.forEach(function (k) {
            if (k.type !== "letter" || k.id === excludeId) return;
            var d = dist(x, y, k.cx, k.cy);
            if (d < bestD) { bestD = d; best = k.id; }
        });
        return best;
    }

    function flush(events) {
        // Send confirmed pending entries while more than holdKeys confirmed
        // entries remain. A tentative entry blocks everything behind it.
        for (;;) {
            var confirmedCount = 0;
            for (var i = 0; i < pending.length; ++i)
                if (!pending[i].tentative) confirmedCount += 1;
            if (confirmedCount <= holdKeys) return;
            if (!pending.length || pending[0].tentative) return;
            var entry = pending.shift();
            sent.push(entry);
            emit(events, { type: "commit", key: entry.key,
                           score: entry.score, reason: entry.reason });
        }
    }

    // Resolve tentative entries that now have a confirmed successor: promote
    // when the key-center path through the tentative key turns sharply
    // (corner was cut while tracing), otherwise discard it as a pass-through.
    function resolveTentatives(events, nextEntry) {
        for (var i = 0; i < pending.length; ++i) {
            var entry = pending[i];
            if (!entry.tentative || entry === nextEntry) continue;
            var prev = i > 0 ? pending[i - 1]
                     : (sent.length ? sent[sent.length - 1] : null);
            var promote = false;
            if (prev && !prev.tentative) {
                var a = keyById[prev.key], b = keyById[entry.key],
                    c = keyById[nextEntry.key];
                var ang = angleDeg(b.cx - a.cx, b.cy - a.cy,
                                   c.cx - b.cx, c.cy - b.cy);
                promote = ang >= params.turnDeg;
            }
            if (promote) {
                entry.tentative = false;
                entry.reason = "tentative-promoted";
                emit(events, { type: "confirm", key: entry.key,
                               score: entry.score, reason: entry.reason,
                               tentative: false });
            } else {
                pending.splice(i, 1);
                i -= 1;
                emit(events, { type: "discard", key: entry.key,
                               reason: "tentative-discarded" });
            }
        }
    }

    function addEntry(events, entry) {
        if (!entry.tentative && entry.key === lastConfirmedKey &&
            entry.reason !== "repeat" && entry.reason !== "end" &&
            entry.t - lastConfirmT < params.cooldownMs) {
            return false; // boundary jitter re-confirmation
        }
        pending.push(entry);
        if (!entry.tentative) {
            lastConfirmedKey = entry.key;
            lastConfirmT = entry.t;
            resolveTentatives(events, entry);
        }
        emit(events, { type: "confirm", key: entry.key, score: entry.score,
                       reason: entry.reason, tentative: !!entry.tentative });
        flush(events);
        emitPending(events);
        return true;
    }

    function confirmStayKey(events, reason, score, t, x, y) {
        return addEntry(events, {
            key: stay.key.id, score: score, reason: reason, t: t,
            tentative: false, alt: altKeyFor(x, y, stay.key.id)
        });
    }

    function newStay(key, sample, entrySpeed) {
        return {
            key: key, enterT: sample.t, lastT: sample.t,
            entryVx: sample.vx, entryVy: sample.vy, entrySpeed: entrySpeed,
            minDist: dist(sample.x, sample.y, key.cx, key.cy),
            minSpeed: sample.windowSpeed,
            minSpeedDist: dist(sample.x, sample.y, key.cx, key.cy),
            stillTime: 0,
            confirmedCount: 0, repeats: 0,
            exitingSince: null, exitVx: 0, exitVy: 0, exitSpeed: 0
        };
    }

    // Evaluate a finished stay that was not dwell-confirmed: direction
    // change or deceleration confirms it, a weaker turn leaves it tentative,
    // anything else is a pass-through and is dropped.
    function finalizeStay(events, sample, isEnd, endInside) {
        if (!stay) return;
        var s = stay;
        stay = null;
        if (s.confirmedCount > 0) return;
        var duration = s.lastT - s.enterT;
        var exitVx = s.exitingSince != null ? s.exitVx : sample.vx;
        var exitVy = s.exitingSince != null ? s.exitVy : sample.vy;
        var exitSpeed = s.exitingSince != null ? s.exitSpeed
                                               : sample.windowSpeed;
        var turn = angleDeg(s.entryVx, s.entryVy, exitVx, exitVy);
        var surrounding = Math.min(s.entrySpeed, exitSpeed);
        var nearCenter = s.minDist <= params.centerDist;

        if (isEnd && endInside) {
            addEntry(events, { key: s.key.id, score: 0.8, reason: "end",
                               t: sample.t, tentative: false,
                               alt: altKeyFor(sample.x, sample.y, s.key.id) });
            return;
        }
        if (duration >= params.minStayMs && nearCenter &&
            turn >= params.turnDeg) {
            addEntry(events, { key: s.key.id,
                               score: Math.min(1, turn / 120),
                               reason: "turn", t: sample.t, tentative: false,
                               alt: altKeyFor(s.key.cx, s.key.cy, s.key.id) });
            return;
        }
        if (duration >= params.minStayMs && nearCenter &&
            s.minSpeedDist <= params.centerDist + 0.1 &&
            s.minSpeed <= params.decelAbsSpeed &&
            surrounding > 1 && s.minSpeed <= params.decelRatio * surrounding) {
            addEntry(events, { key: s.key.id,
                               score: Math.min(1, 1 - s.minSpeed / surrounding),
                               reason: "decel", t: sample.t, tentative: false,
                               alt: altKeyFor(s.key.cx, s.key.cy, s.key.id) });
            return;
        }
        if (!isEnd && duration >= params.minStayMs &&
            s.minDist <= params.centerDist + 0.1 &&
            turn >= params.tentativeTurnDeg) {
            addEntry(events, { key: s.key.id,
                               score: Math.min(0.6, turn / 150),
                               reason: "tentative-turn", t: sample.t,
                               tentative: true,
                               alt: altKeyFor(s.key.cx, s.key.cy, s.key.id) });
        }
        // Otherwise: pass-through key, intentionally not recorded.
    }

    function processSample(sample) {
        var events = [];
        if (ended) return events;
        if (!started) {
            started = true;
            startT = sample.t; startX = sample.x; startY = sample.y;
        }
        maxMove = Math.max(maxMove, dist(sample.x, sample.y, startX, startY));
        inCancelZone = !!sample.cancelZone || sample.y < params.cancelY;
        if (inCancelZone) {
            rawWindow = [];
            posHistory = [];
            last = { t: sample.t, x: sample.x, y: sample.y,
                     vx: 0, vy: 0, speed: 0, windowSpeed: 0 };
            return events;
        }

        rawWindow.push({ x: sample.x, y: sample.y });
        if (rawWindow.length > params.smoothWindow) rawWindow.shift();
        var sx = 0, sy = 0;
        rawWindow.forEach(function (p) { sx += p.x; sy += p.y; });
        sx /= rawWindow.length; sy /= rawWindow.length;

        var vx = 0, vy = 0, speed = 0, dt = 0;
        if (last && sample.t > last.t) {
            dt = sample.t - last.t;
            vx = (sx - last.x) / dt * 1000;
            vy = (sy - last.y) / dt * 1000;
            speed = Math.sqrt(vx * vx + vy * vy);
        }
        // Windowed speed magnitude: displacement over the last
        // speedWindowMs. Instantaneous sample-to-sample speed collapses
        // on duplicate heartbeat samples (the UI pushes the last position
        // every 20ms), which made pass-through keys look like deceleration
        // stops (extra "y" in on-device "tesuto"). Direction vectors and
        // dwell still-time keep the instantaneous values, whose lag-free
        // response turn/dwell detection depends on.
        posHistory.push({ t: sample.t, x: sx, y: sy });
        while (posHistory.length > 1 &&
               posHistory[1].t <= sample.t - params.speedWindowMs)
            posHistory.shift();
        var ref = posHistory[0];
        var histDt = sample.t - ref.t;
        var windowSpeed = speed;
        if (histDt >= 10)
            windowSpeed = dist(sx, sy, ref.x, ref.y) / histDt * 1000;
        var cur = { t: sample.t, x: sx, y: sy, vx: vx, vy: vy,
                    speed: speed, windowSpeed: windowSpeed };
        var prevSpeed = last ? last.windowSpeed : 0;
        last = cur;

        // Key attribution with hysteresis around the current stay.
        var key = null;
        if (stay) {
            var k = stay.key, m = params.hysteresis;
            if (sx >= k.x - m && sx < k.x + k.w + m &&
                sy >= k.y - m && sy < k.y + k.h + m)
                key = k;
        }
        if (!key) {
            var hit = keyAt(sx, sy);
            if (hit && hit.traceable) key = hit;
        }

        if (stay && key && key.id !== stay.key.id) {
            finalizeStay(events, cur, false, false);
        }
        if (stay && !key) {
            if (stay.exitingSince == null) {
                stay.exitingSince = sample.t;
                stay.exitVx = vx; stay.exitVy = vy;
                stay.exitSpeed = windowSpeed;
            } else if (sample.t - stay.exitingSince >= params.gapGraceMs) {
                finalizeStay(events, cur, false, false);
            }
        }
        if (!stay && key) {
            stay = newStay(key, cur, Math.max(prevSpeed, windowSpeed));
            if (!sawStartKey) {
                sawStartKey = true;
                stay.confirmedCount = 1;
                var d0 = dist(sx, sy, key.cx, key.cy);
                addEntry(events, {
                    key: key.id,
                    score: Math.max(0.5, 1 - d0),
                    reason: "start", t: sample.t, tentative: false,
                    alt: altKeyFor(sx, sy, key.id)
                });
            }
        }
        if (stay && key && key.id === stay.key.id) {
            stay.exitingSince = null;
            stay.lastT = sample.t;
            stay.minDist = Math.min(stay.minDist,
                                    dist(sx, sy, stay.key.cx, stay.key.cy));
            if (dt > 0) {
                if (windowSpeed < stay.minSpeed) {
                    stay.minSpeed = windowSpeed;
                    stay.minSpeedDist = dist(sx, sy,
                                             stay.key.cx, stay.key.cy);
                }
                var stillDt = Math.min(dt, 50);
                if (speed < params.stillSpeed) stay.stillTime += stillDt;
                else stay.stillTime = Math.max(0, stay.stillTime - stillDt);
            }
            // Dwell confirmation and same-key repeats while still inside.
            if (stay.confirmedCount === 0 &&
                stay.stillTime >= params.dwellMs) {
                if (confirmStayKey(events, "dwell",
                                   Math.min(1, stay.stillTime / params.dwellMs),
                                   sample.t, sx, sy))
                    stay.confirmedCount = 1;
            } else if (stay.confirmedCount > 0 &&
                       stay.stillTime >= params.dwellMs +
                           params.repeatMs * (stay.repeats + 1)) {
                if (confirmStayKey(events, "repeat", 0.9, sample.t, sx, sy)) {
                    stay.confirmedCount += 1;
                    stay.repeats += 1;
                }
            }
        }
        return events;
    }

    function snapshot() {
        return {
            sent: sentText(), pending: pendingText(),
            preview: sentText() + pendingText(),
            candidates: candidates(),
            currentKey: stay ? stay.key.id : null,
            inCancelZone: inCancelZone,
            ended: ended, cancelled: cancelled
        };
    }

    // Candidate list for the future scoring phase: the primary sequence,
    // plus a variant with the last pending key swapped for its recorded
    // alternative. Scores are mean entry confidence.
    function candidates() {
        var all = sent.concat(pending.filter(function (e) { return !e.tentative; }));
        if (!all.length) return [];
        var mean = all.reduce(function (a, e) { return a + e.score; }, 0) / all.length;
        var list = [{ text: all.map(function (e) { return e.key; }).join(""),
                      score: mean, sentLength: sent.length }];
        for (var i = pending.length - 1; i >= 0; --i) {
            if (!pending[i].tentative && pending[i].alt) {
                var variant = all.slice();
                var idx = sent.length + i;
                variant[idx] = { key: pending[i].alt, score: pending[i].score * 0.6 };
                list.push({
                    text: variant.map(function (e) { return e.key; }).join(""),
                    score: mean * 0.6, sentLength: sent.length
                });
                break;
            }
        }
        return list;
    }

    function doCancel(events) {
        var discarded = pendingText();
        pending = [];
        cancelled = true;
        ended = true;
        emit(events, { type: "cancel", discarded: discarded });
        emitPending(events);
        return events;
    }

    return {
        params: params,
        holdKeys: holdKeys,
        begin: function (sample) { return processSample(sample); },
        push: function (sample) { return processSample(sample); },
        // end(sample?) optionally processes a final position first. In the
        // cancel zone the pending region is discarded; otherwise the end
        // key is confirmed and everything pending is sent.
        end: function (sample) {
            var events = sample ? processSample(sample) : [];
            if (ended) return { events: events, tap: false, snapshot: snapshot() };
            if (inCancelZone) {
                doCancel(events);
                return { events: events, tap: false, snapshot: snapshot() };
            }
            var isTap = started && last &&
                (last.t - startT) < params.tapMaxMs &&
                maxMove < params.tapMaxMove;
            if (stay) {
                var endInside = last &&
                    last.x >= stay.key.x && last.x < stay.key.x + stay.key.w &&
                    last.y >= stay.key.y && last.y < stay.key.y + stay.key.h;
                finalizeStay(events, last || { t: startT, x: startX, y: startY,
                                               vx: 0, vy: 0, speed: 0,
                                               windowSpeed: 0 },
                             true, !!endInside);
            }
            // Drop unresolved tentative entries; send the rest.
            for (var i = pending.length - 1; i >= 0; --i) {
                if (pending[i].tentative) {
                    emit(events, { type: "discard", key: pending[i].key,
                                   reason: "tentative-at-end" });
                    pending.splice(i, 1);
                }
            }
            var savedHold = holdKeys;
            holdKeys = 0;
            flush(events);
            holdKeys = savedHold;
            ended = true;
            emitPending(events);
            return { events: events, tap: !!isTap, snapshot: snapshot() };
        },
        cancel: function () {
            if (ended) return [];
            return doCancel([]);
        },
        // Revise a pending entry by index. Sent entries have no revision
        // path by design; returns false for out-of-range / non-letter.
        replacePending: function (index, keyId) {
            if (index < 0 || index >= pending.length) return false;
            var key = keyById[keyId];
            if (!key || key.type !== "letter") return false;
            var from = pending[index].key;
            pending[index].key = keyId;
            pending[index].reason = "revised";
            pending[index].tentative = false;
            if (onEvent) onEvent({ type: "revise", index: index,
                                   from: from, to: keyId });
            return true;
        },
        removePending: function (index) {
            if (index < 0 || index >= pending.length) return false;
            pending.splice(index, 1);
            return true;
        },
        snapshot: snapshot,
        candidates: candidates,
        sentText: sentText,
        pendingText: pendingText
    };
}

// Convenience batch decode: begin with the first sample, push the rest,
// then end. Returns {text, sent, pending, tap, cancelled, events, candidates}.
function decodeTrace(samples, options) {
    var decoder = createDecoder(options);
    var events = [];
    if (!samples || !samples.length)
        return { text: "", sent: "", pending: "", tap: false,
                 cancelled: false, events: events, candidates: [] };
    events = events.concat(decoder.begin(samples[0]));
    for (var i = 1; i < samples.length; ++i)
        events = events.concat(decoder.push(samples[i]));
    var result = decoder.end();
    events = events.concat(result.events);
    return {
        text: result.snapshot.preview,
        sent: result.snapshot.sent,
        pending: result.snapshot.pending,
        tap: result.tap,
        cancelled: result.snapshot.cancelled,
        events: events,
        candidates: result.snapshot.candidates
    };
}

if (typeof module !== "undefined") {
    module.exports = {
        DEFAULT_PARAMS: DEFAULT_PARAMS,
        PRESETS: PRESETS,
        SEND_MODES: SEND_MODES,
        resolveParams: resolveParams,
        BOARD: BOARD,
        LETTER_ROWS: LETTER_ROWS,
        KEYS: KEYS,
        keyById: keyById,
        buildKeys: buildKeys,
        keyAt: keyAt,
        validateLayout: validateLayout,
        checkRomaji: checkRomaji,
        createDecoder: createDecoder,
        decodeTrace: decodeTrace
    };
}

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../NazoriLogic.js");
const F = require("./helpers/trace-fixture.cjs");

function decode(word, traceOpts, decoderOpts) {
    return L.decodeTrace(F.makeTrace(word, traceOpts), decoderOpts);
}
function stream(word, decoderOpts, traceOpts) {
    const d = L.createDecoder(decoderOpts);
    const s = F.makeTrace(word, traceOpts);
    d.begin(s[0]);
    for (let i = 1; i < s.length; ++i) d.push(s[i]);
    return d;
}

// --- LayoutModel (T1-2) ----------------------------------------------------

test("layout: QWERTY rows with stagger, aux keys tap-only", () => {
    assert.deepEqual(L.validateLayout(), []);
    const letters = L.KEYS.filter((k) => k.type === "letter");
    assert.equal(letters.length, 26);
    assert.ok(letters.every((k) => k.traceable));
    const row = (r) => letters.filter((k) => k.row === r)
        .sort((a, b) => a.col - b.col).map((k) => k.id).join("");
    assert.equal(row(0), "qwertyuiop");
    assert.equal(row(1), "asdfghjkl");
    assert.equal(row(2), "zxcvbnm");
    // Stagger: each row starts further right than the one above.
    assert.ok(L.keyById.a.cx > L.keyById.q.cx);
    assert.ok(L.keyById.z.cx > L.keyById.a.cx);
    const aux = L.KEYS.filter((k) => k.type !== "letter");
    assert.deepEqual(aux.map((k) => k.action).sort(),
        ["backspace", "eisu", "enter", "space", "symbol-layer"]);
    assert.ok(aux.every((k) => !k.traceable));
});

test("layout validation catches duplicates, missing letters, overlaps", () => {
    const broken = L.buildKeys().filter((k) => k.id !== "q");
    broken.push(Object.assign({}, L.keyById.a)); // duplicate a, overlapping
    const errors = L.validateLayout(broken);
    assert.ok(errors.some((e) => e.includes("missing letter: q")), errors);
    assert.ok(errors.some((e) => e.includes("duplicate")), errors);
    assert.ok(errors.some((e) => e.includes("overlap")), errors);
});

test("keyAt finds letters and aux keys, gaps are null", () => {
    const g = F.centerOf("g");
    assert.equal(L.keyAt(g.x, g.y).id, "g");
    assert.equal(L.keyAt(5, 3.5).id, "space");
    assert.equal(L.keyAt(0.5, 0.5).id, "q");
    assert.equal(L.keyAt(10.4, 0.1), null);
});

// --- Fixture generator (T2-1) ----------------------------------------------

test("fixture traces are JSON-serializable and decode identically", () => {
    const samples = F.makeTrace("arigatou");
    const roundTripped = JSON.parse(JSON.stringify(samples));
    assert.equal(L.decodeTrace(roundTripped).text, "arigatou");
    assert.ok(samples.every((s, i) => i === 0 || s.t >= samples[i - 1].t));
});

// --- Basic decoding (T2-2, spec 10.1) ---------------------------------------

const JAPANESE = ["arigatou", "konnichiha", "toukyou", "ohayou",
                  "sumimasen", "gakkou", "zutto", "sensei"];
const ENGLISH = ["hello", "thank", "you", "keyboard"];

test("dwell tracing decodes Japanese words", () => {
    for (const w of JAPANESE)
        assert.equal(decode(w).text, w, w);
});

test("dwell tracing decodes English words (language-agnostic core)", () => {
    for (const w of ENGLISH)
        assert.equal(decode(w).text, w, w);
});

test("slow tracing (decelerate at keys, no full stop) decodes", () => {
    // Same-key repeats need a dwell by design, so doubled letters are
    // excluded here and covered by the dwell tests.
    for (const w of ["arigatou", "toukyou", "ohayou", "sumimasen",
                     "sensei", "thank", "you", "keyboard"])
        assert.equal(decode(w, { mode: "slow" }).text, w, w);
});

test("constant-speed tracing decodes when turns are sharp", () => {
    for (const w of ["toukyou", "sumimasen", "sensei", "you"])
        assert.equal(decode(w, { mode: "constant" }).text, w, w);
});

test("straight-line keys need deceleration: etu boundary", () => {
    assert.equal(decode("etu", { mode: "dwell" }).text, "etu");
    assert.equal(decode("etu", { mode: "slow" }).text, "etu");
    // No dwell, no decel, no turn at t: it is a pass-through by design.
    assert.equal(decode("etu", { mode: "constant" }).text, "eu");
});

test("pass-through keys are suppressed on long straight crossings", () => {
    // a->o crosses the whole top row; g->a inside arigatou crosses f,d,s
    // dead-center. Neither may pick up intermediate keys.
    assert.equal(decode("ao").text, "ao");
    assert.equal(decode("arigatou").text, "arigatou");
    assert.equal(decode("keyboard").text, "keyboard");
});

test("tesuto in one gesture does not pick up the y between u and t", () => {
    // On-device regression (2026-12-14): tracing テスト in one gesture
    // produced テスyと. The y sits on the straight u->t leg, just before
    // the intended t, so deceleration toward t (and duplicate heartbeat
    // samples from the UI's 20ms still-timer) made it look like a
    // deceleration stop.
    for (const mode of ["dwell", "slow", "constant"])
        for (const speed of [6, 8, 12])
            assert.equal(decode("tesuto", { mode, speed }).text, "tesuto",
                         `${mode} ${speed}`);
    // Same traces with a duplicate of the previous sample interleaved
    // halfway between touch samples, simulating the still-timer pushing
    // the last position while the finger moves. At speed 6 this used to
    // decode as tesyuto (slow) and tresuytyuio (constant/dwell).
    const withHeartbeat = (mode, speed) => {
        const base = F.makeTrace("tesuto", { mode, speed, dt: 16 });
        const dup = [];
        base.forEach((s, i) => {
            dup.push(s);
            if (i < base.length - 1)
                dup.push({ t: s.t + 8, x: s.x, y: s.y });
        });
        return L.decodeTrace(dup).text;
    };
    for (const mode of ["dwell", "slow", "constant"])
        for (const speed of [6, 8, 12])
            assert.equal(withHeartbeat(mode, speed), "tesuto",
                         `heartbeat ${mode} ${speed}`);
});

test("same-key repeats come from extended dwell (kk, nn, tt, ll)", () => {
    for (const w of ["gakkou", "konnichiha", "zutto", "hello"])
        assert.equal(decode(w).text, w, w);
    // Without the extended dwell the repeat does not fire.
    assert.equal(decode("gakkou", { mode: "slow" }).text, "gakou");
});

test("boundary jitter does not re-confirm keys", () => {
    const pts = [{ x: 1, y: 1.5, dwellMs: 50 }];
    for (let i = 0; i < 6; ++i) {
        pts.push({ x: 1.52, y: 1.5 }); // across the a/s boundary
        pts.push({ x: 1.42, y: 1.5 });
    }
    pts.push({ x: 1, y: 1.5, dwellMs: 50 });
    assert.equal(L.decodeTrace(F.makePointTrace(pts, { speed: 6 })).text, "a");
});

test("tap is a single key; a held key is not a tap", () => {
    const a = F.centerOf("a");
    const tap = L.decodeTrace([{ t: 0, x: a.x, y: a.y },
                               { t: 80, x: a.x + 0.05, y: a.y }]);
    assert.equal(tap.text, "a");
    assert.equal(tap.tap, true);
    const held = L.decodeTrace([{ t: 0, x: a.x, y: a.y },
                                { t: 400, x: a.x, y: a.y }]);
    assert.equal(held.tap, false);
});

test("end key is included even without dwell at the end", () => {
    // Arrive at u and lift immediately: u still counts.
    const pts = [{ ...F.centerOf("a"), dwellMs: 140 },
                 { ...F.centerOf("u"), dwellMs: 0 }];
    assert.equal(L.decodeTrace(F.makePointTrace(pts)).text, "au");
});

// --- Streaming send / pending region (T2-4) ---------------------------------

test("send modes: immediate / standard 1-key delay / accuracy hold", () => {
    const imm = stream("arigatou", { sendMode: "immediate" });
    assert.equal(imm.sentText(), "arigatou");
    assert.equal(imm.pendingText(), "");

    const std = stream("arigatou", { sendMode: "standard" });
    assert.equal(std.sentText(), "arigato");
    assert.equal(std.pendingText(), "u");
    assert.equal(std.end().snapshot.preview, "arigatou");

    const acc = stream("arigatou", { sendMode: "accuracy" });
    assert.equal(acc.sentText(), "ariga");
    assert.equal(acc.pendingText(), "tou");
    assert.equal(acc.end().snapshot.sent, "arigatou");
});

test("commit events arrive sequentially while tracing", () => {
    const commits = [];
    const d = L.createDecoder({
        onEvent: (e) => { if (e.type === "commit") commits.push(e.key); }
    });
    const s = F.makeTrace("toukyou");
    d.begin(s[0]);
    for (let i = 1; i < s.length; ++i) d.push(s[i]);
    // Everything but the held last key is already sent before lifting.
    assert.equal(commits.join(""), "toukyo");
    d.end();
    assert.equal(commits.join(""), "toukyou");
});

test("pending region can be revised; sent region cannot", () => {
    const d = stream("arigatou", { sendMode: "standard" });
    assert.equal(d.sentText(), "arigato");
    assert.equal(d.replacePending(0, "o"), true);
    assert.equal(d.end().snapshot.preview, "arigatoo");
    // No API reaches into the sent region.
    const d2 = stream("arigatou", { sendMode: "standard" });
    assert.equal(d2.replacePending(1, "x"), false);
    assert.equal(d2.replacePending(0, "space"), false); // letters only
    assert.equal(d2.end().snapshot.preview, "arigatou");
});

test("candidates carry scores and an alternative for the pending key", () => {
    const d = stream("arigatou", { sendMode: "standard" });
    const cands = d.candidates();
    assert.equal(cands[0].text, "arigatou");
    assert.equal(cands[0].sentLength, 7);
    assert.ok(cands[0].score > 0 && cands[0].score <= 1);
    assert.equal(cands.length, 2);
    assert.ok(cands[1].score < cands[0].score);
    assert.ok(cands[1].text.startsWith("arigato")); // sent part is fixed
});

test("weak turn stays tentative, later trajectory promotes it", () => {
    // Corner cut near d on the way s -> r: the turn at d is too weak to
    // confirm outright, but the s-d-r center path turns sharply.
    const pts = [{ ...F.centerOf("s"), dwellMs: 140 },
                 { x: 3.0, y: 1.2 },
                 { ...F.centerOf("r"), dwellMs: 140 }];
    const r = L.decodeTrace(F.makePointTrace(pts));
    assert.equal(r.text, "sdr");
    assert.ok(r.events.some((e) => e.type === "confirm" &&
        e.key === "d" && e.tentative));
    assert.ok(r.events.some((e) => e.reason === "tentative-promoted"));
});

test("cancel before sending discards everything", () => {
    const d = L.createDecoder({});
    const a = F.centerOf("a");
    d.begin({ t: 0, x: a.x, y: a.y });
    d.push({ t: 50, x: a.x + 0.2, y: a.y });
    assert.equal(d.sentText(), "");
    d.push({ t: 100, x: a.x, y: -1 }); // cancel zone
    const r = d.end();
    assert.equal(r.snapshot.cancelled, true);
    assert.equal(r.snapshot.sent, "");
    assert.ok(r.events.some((e) => e.type === "cancel" &&
        e.discarded === "a"));
});

test("cancel after sending discards only the pending region", () => {
    const d = stream("arigatou", { sendMode: "standard" });
    assert.equal(d.sentText(), "arigato");
    const s = F.makeTrace("arigatou");
    d.push({ t: s[s.length - 1].t + 50, x: 6.5, y: -1 });
    const r = d.end();
    assert.equal(r.snapshot.cancelled, true);
    assert.equal(r.snapshot.sent, "arigato"); // u was pending, now gone
});

test("explicit cancel() discards pending, keeps sent", () => {
    const d = stream("toukyou", { sendMode: "accuracy" });
    const sentBefore = d.sentText();
    const events = d.cancel();
    assert.equal(d.sentText(), sentBefore);
    assert.equal(d.pendingText(), "");
    assert.ok(events.some((e) => e.type === "cancel"));
});

test("leaving and re-entering the cancel zone resumes the trace", () => {
    const d = L.createDecoder({});
    const s = F.makeTrace("arigatou");
    d.begin(s[0]);
    let i = 1;
    for (; i < 40; ++i) d.push(s[i]);
    d.push({ t: s[39].t + 10, x: 3.5, y: -1 });
    for (; i < s.length; ++i) d.push(s[i]);
    assert.equal(d.end().snapshot.preview, "arigatou");
});

// --- Presets (T2-5) ----------------------------------------------------------

test("presets resolve and change borderline decisions", () => {
    assert.equal(L.resolveParams("standard").dwellMs,
                 L.DEFAULT_PARAMS.dwellMs);
    assert.ok(L.resolveParams("careful").dwellMs >
              L.resolveParams("fast").dwellMs);
    // ~50 degree turn at g, then dwell on y. Careful drops g, standard
    // promotes the tentative g, fast confirms it directly.
    const pts = [F.centerOf("a"), F.centerOf("g"),
        { x: 5 + 1.5 * Math.cos(-50 * Math.PI / 180),
          y: 1.5 + 1.5 * Math.sin(-50 * Math.PI / 180), dwellMs: 140 }];
    const trace = F.makePointTrace(pts);
    assert.equal(L.decodeTrace(trace, { preset: "careful" }).text, "ay");
    assert.equal(L.decodeTrace(trace, { preset: "standard" }).text, "agy");
    assert.equal(L.decodeTrace(trace, { preset: "fast" }).text, "agy");
});

// --- RomajiCheck (T2-6) ------------------------------------------------------

test("romaji check accepts valid spellings incl. variants", () => {
    for (const w of ["arigatou", "konnichiha", "gakkou", "shi", "chi",
                     "tsu", "si", "ti", "tu", "hu", "ji", "kya", "xtu",
                     "nn", "n", "sensei", "zutto"])
        assert.equal(L.checkRomaji(w).ok, true, w);
});

test("romaji check flags bad clusters without rewriting", () => {
    const bad = L.checkRomaji("akb");
    assert.equal(bad.ok, false);
    assert.equal(bad.text, "akb");
    assert.ok(bad.issues.some((i) => i.severity === "warn"));
    assert.equal(L.checkRomaji("kt").ok, false);
});

test("romaji check treats trailing incomplete syllable as info", () => {
    const r = L.checkRomaji("arigat");
    assert.equal(r.ok, true);
    assert.ok(r.issues.some((i) => i.severity === "info"));
});

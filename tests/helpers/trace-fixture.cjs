"use strict";
// Synthetic trace generator for decoder tests (task T2-1).
//
// Builds a sample sequence that visits the centers of the given keys in
// order, so tests can express "trace arigatou" without hand-writing points.
// Samples are plain JSON ({t, x, y}) and can be serialized as fixtures.
//
// Options:
//   dt          sample interval ms (default 10)
//   speed       travel speed in key units/sec (default 12)
//   mode        "dwell"    pause at every key (default)
//               "slow"     ease in/out of every key, no full stop
//               "constant" no pause, no easing (turns only)
//   dwellMs     pause length in dwell mode (default 140)
//   doubleDwellMs pause for a doubled letter (default dwellMs + 300, long
//               enough to trigger the same-key repeat)
//   dwellAt     {index: ms} per-position pause overrides (dwell mode)
//   startT      first timestamp (default 0)
const L = require("../../NazoriLogic.js");

function centerOf(id) {
    const k = L.keyById[id];
    if (!k) throw new Error("unknown key: " + id);
    return { x: k.cx, y: k.cy };
}

function makeTrace(word, options) {
    const opts = Object.assign({
        dt: 10, speed: 12, mode: "dwell",
        dwellMs: 140, doubleDwellMs: null, dwellAt: null, startT: 0
    }, options || {});
    const doubleDwell = opts.doubleDwellMs == null
        ? opts.dwellMs + 300 : opts.doubleDwellMs;
    const ids = String(word).split("");
    const points = ids.map(centerOf);
    const samples = [];
    let t = opts.startT;
    const push = (x, y) => samples.push({ t: Math.round(t), x, y });

    for (let i = 0; i < points.length; ++i) {
        const p = points[i];
        if (i === 0) {
            push(p.x, p.y);
        } else {
            const prev = points[i - 1];
            const d = Math.hypot(p.x - prev.x, p.y - prev.y);
            if (d > 1e-9) {
                const travelMs = d / opts.speed * 1000;
                const steps = Math.max(1, Math.round(travelMs / opts.dt));
                for (let s = 1; s <= steps; ++s) {
                    const u = s / steps;
                    // smoothstep easing for "slow": speed ~0 at both ends.
                    const e = opts.mode === "slow" ? u * u * (3 - 2 * u) : u;
                    t += travelMs / steps;
                    push(prev.x + (p.x - prev.x) * e,
                         prev.y + (p.y - prev.y) * e);
                }
            }
        }
        // Pause at this key (dwell mode). A doubled letter is one long
        // pause; the repeat fires from still time, not from re-entry.
        let pause = 0;
        if (opts.mode === "dwell") {
            pause = opts.dwellMs;
            if (opts.dwellAt && opts.dwellAt[i] != null)
                pause = opts.dwellAt[i];
            if (ids[i + 1] === ids[i]) pause = 0; // merged into next pause
            else if (ids[i - 1] === ids[i]) pause = doubleDwell;
        }
        const pauseSteps = Math.round(pause / opts.dt);
        for (let s = 0; s < pauseSteps; ++s) {
            t += opts.dt;
            push(p.x, p.y);
        }
    }
    return samples;
}

// Trace through explicit points [{x, y, dwellMs}] at constant speed, for
// geometry-specific cases (jitter, cancel zone, corner cutting).
function makePointTrace(points, options) {
    const opts = Object.assign({ dt: 10, speed: 12, startT: 0 }, options || {});
    const samples = [];
    let t = opts.startT;
    const push = (x, y) => samples.push({ t: Math.round(t), x, y });
    points.forEach((p, i) => {
        if (i === 0) {
            push(p.x, p.y);
        } else {
            const prev = points[i - 1];
            const d = Math.hypot(p.x - prev.x, p.y - prev.y);
            const travelMs = d / opts.speed * 1000;
            const steps = Math.max(1, Math.round(travelMs / opts.dt));
            for (let s = 1; s <= steps; ++s) {
                t += travelMs / steps;
                push(prev.x + (p.x - prev.x) * s / steps,
                     prev.y + (p.y - prev.y) * s / steps);
            }
        }
        const pauseSteps = Math.round((p.dwellMs || 0) / opts.dt);
        for (let s = 0; s < pauseSteps; ++s) {
            t += opts.dt;
            push(p.x, p.y);
        }
    });
    return samples;
}

module.exports = { makeTrace, makePointTrace, centerOf };

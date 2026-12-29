/**
 * Which two shapes are on screen, and how far one has become the other.
 *
 * The shapes are numbered along one slider, so a jump from 1 to 6 used to run through
 * the four in between. A morph now goes straight from one shape to another. Changing
 * your mind halfway never makes the field jump: going back plays the morph in reverse,
 * and a third shape waits a moment while the current one finishes quickly.
 *
 * Pure state: the caller passes the time in.
 *
 * @module core/shape-morph
 */
import { clamp, clamp01, smooth01 } from './math.js';

export const MORPH_MS = 1700;
/** Time allowed to finish an interrupted morph before the next one starts. */
export const MORPH_HURRY_MS = 260;

export function createShapeMorph({ shapes = 6, duration = MORPH_MS, hurry = MORPH_HURRY_MS } = {}) {
    let a = 0, b = 0, mix = 0;
    let tween = null;   // { from, to, started, duration } on mix
    let queued = null;

    const settle = (shape) => { a = b = shape; mix = 0; tween = null; };
    const start = (target, now) => { b = target; mix = 0; tween = { from: 0, to: 1, started: now, duration }; };

    return {
        get a() { return a; },
        get b() { return b; },
        get mix() { return mix; },
        get active() { return tween !== null; },
        /** The shape that currently dominates the picture. */
        get dominant() { return mix >= 0.5 ? b : a; },
        /** Position on the shape slider. */
        get value() { return a + (b - a) * mix; },
        /** Where the field will end up. */
        get target() { return queued ?? (tween && tween.to === 0 ? a : tween ? b : this.dominant); },

        /** Hold a slider position: 2.3 is mostly shape 2 with some of shape 3. */
        set(value) {
            const v = clamp(Number(value) || 0, 0, shapes - 1);
            queued = null;
            settle(Math.floor(v));
            mix = v - a;
            if (mix > 0) b = a + 1;
        },

        /** Head for one shape, from wherever the field is now. */
        go(target, now) {
            const to = clamp(Math.round(Number(target) || 0), 0, shapes - 1);
            queued = null;
            if (mix === 0) {
                if (to !== a) start(to, now);
                else settle(a);
                return;
            }
            if (to === a || to === b) {
                const end = to === b ? 1 : 0;
                if (tween && tween.to === end) return;
                tween = { from: mix, to: end, started: now, duration: duration * Math.abs(end - mix) };
                return;
            }
            const end = mix >= 0.5 ? 1 : 0;
            tween = { from: mix, to: end, started: now, duration: hurry };
            queued = to;
        },

        tick(now) {
            if (!tween) return;
            const progress = tween.duration > 0 ? clamp01((now - tween.started) / tween.duration) : 1;
            mix = tween.from + (tween.to - tween.from) * smooth01(0, 1, progress);
            if (progress < 1) return;
            settle(tween.to === 1 ? b : a);
            if (queued !== null) {
                const next = queued;
                queued = null;
                if (next !== a) start(next, now);
            }
        }
    };
}

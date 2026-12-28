/**
 * Looks past a hand that is only resting in view.
 *
 * The recognizer follows one hand, because following two costs twice as much on every
 * frame. It keeps whichever it finds first, and with both hands in the picture that was
 * the resting one a quarter of the time (VALIDATION.md), leaving the raised hand
 * ignored. So when the hand being followed has hung down for a moment, its place in the
 * picture is covered and the recognizer has to look for another.
 *
 * Pure: time is passed in, and the caller does the covering.
 *
 * @module gesture/attention
 */
import { clamp01 } from '../core/math.js';

export const RAISED = 0.35;
export const RESTING_MS = 300;
export const COVERED_MS = 1500;
const MARGIN = 0.35;

/** @returns {{x:number, y:number, width:number, height:number}|null} bounds in [0,1] */
export function handBounds(lm) {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const p of lm || []) {
        if (!p) continue;
        if (p.x < left) left = p.x;
        if (p.x > right) right = p.x;
        if (p.y < top) top = p.y;
        if (p.y > bottom) bottom = p.y;
    }
    return left <= right ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

function padded({ x, y, width, height }) {
    const left = clamp01(x - width * MARGIN), top = clamp01(y - height * MARGIN);
    return {
        x: left, y: top,
        width: clamp01(x + width * (1 + MARGIN)) - left,
        height: clamp01(y + height * (1 + MARGIN)) - top
    };
}

export function createAttention() {
    let restingSince = null, covered = null, coveredAt = 0;
    return {
        /** The area to cover in the next frame, or null. */
        get covered() { return covered; },
        reset() { restingSince = null; covered = null; },
        /**
         * @param {{raised:number, bounds:object|null}|null} hand what the last frame showed
         * @param {number} now ms
         */
        see(hand, now) {
            if (!hand) {
                restingSince = null;
                // Nobody else there. The covered hand may have been raised where it lay.
                if (covered && now - coveredAt >= COVERED_MS) covered = null;
            } else if (hand.raised >= RAISED) {
                restingSince = null;
                covered = null;
            } else {
                restingSince ??= now;
                if (hand.bounds && now - restingSince >= RESTING_MS) {
                    covered = padded(hand.bounds);
                    coveredAt = now;
                    restingSince = null;
                }
            }
            return covered;
        }
    };
}

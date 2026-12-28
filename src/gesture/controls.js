/**
 * What a recognised hand does: where it points on screen, and how it holds a value.
 *
 * @module gesture/controls
 */
import { clamp, OneEuroFilter } from '../core/math.js';

/**
 * Steady while the hand is still, quick when it moves: `beta` raises the cutoff with
 * speed. It used to be so small that the filters never opened, and pointing trailed the
 * finger by a seventh of a second. Speeds are in frame heights (or log size) per second.
 */
const SMOOTHING = Object.freeze({
    point:  [1.4, 5, 3],
    size:   [1.0, 1.2, 3],
    across: [1.2, 3, 3]
});
/** @param {keyof SMOOTHING} kind */
export const createHandFilter = (kind) => new OneEuroFilter(30, ...SMOOTHING[kind]);

/**
 * The part of the camera frame that covers the whole screen. Reaching the edge of the
 * frame would mean moving the hand half out of it, and a hand that is cut off is lost.
 * It sits above the middle because the fingertip does: the rest of the hand is below it.
 */
export const REACH = Object.freeze({ centerX: 0.5, centerY: 0.40, width: 0.72, height: 0.50 });

/**
 * Map a point in the mirrored camera frame to screen coordinates in [-1, 1], y up.
 *
 * The same movement of the hand travels the same distance on screen in every direction,
 * whatever the shapes of the two frames.
 *
 * @param {number} x mirrored, 0 (left) to 1 (right)
 * @param {number} y 0 (top) to 1 (bottom)
 * @param {number} frameAspect camera frame width / height
 * @param {number} viewAspect screen width / height
 * @param {{set:(x:number, y:number) => void}} out
 */
export function handToScreen(x, y, frameAspect, viewAspect, out) {
    const frame = frameAspect > 1e-6 ? frameAspect : 4 / 3;
    const view = viewAspect > 1e-6 ? viewAspect : 1;
    // Screen heights travelled per frame height: enough to reach both pairs of edges.
    const gain = Math.max(1 / REACH.height, view / (REACH.width * frame));
    out.set(
        clamp((x - REACH.centerX) * 2 * gain * frame / view, -1, 1),
        clamp((REACH.centerY - y) * 2 * gain, -1, 1)
    );
}

/** Middle of the palm, which stays put while the fingers move. */
export function palmCenter(lm, out) {
    if (!lm?.[0] || !lm[5] || !lm[17]) return null;
    out.x = (lm[0].x + lm[5].x + lm[17].x) / 3;
    out.y = (lm[0].y + lm[5].y + lm[17].y) / 3;
    return out;
}

/**
 * Hold a value by hand.
 *
 * The value stays where it is when the hand takes hold and then follows how far the hand
 * has moved since. Tying the value to the hand's absolute position made it jump the
 * moment a gesture was recognised, and a hand held at a comfortable distance could not
 * leave it alone.
 *
 * @param {object} o
 * @param {number} o.min
 * @param {number} o.max
 * @param {number} o.gain     change in value per unit of hand movement
 * @param {number} o.deadZone movement ignored around the point where the hand took hold
 */
export function createGrip({ min, max, gain, deadZone = 0 }) {
    let start = null, held = 0;
    return {
        get active() { return start !== null; },
        release() { start = null; },
        /**
         * @param {number} position where the hand is now
         * @param {number} current  the value as it stands, read when the hand takes hold
         */
        move(position, current) {
            if (!Number.isFinite(position)) return clamp(current, min, max);
            if (start === null) {
                start = position;
                held = clamp(current, min, max);
                return held;
            }
            const travel = position - start;
            const beyond = Math.sign(travel) * Math.max(0, Math.abs(travel) - deadZone);
            const wanted = held + beyond * gain;
            const value = clamp(wanted, min, max);
            // Past the end the hold slides along, so turning back answers at once.
            if (value !== wanted) start += (wanted - value) / gain;
            return value;
        }
    };
}

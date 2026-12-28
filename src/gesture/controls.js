/**
 * What a recognised hand does: where it points on screen, and how it holds a value.
 *
 * @module gesture/controls
 */
import { clamp, smooth01, OneEuroFilter } from '../core/math.js';

/**
 * Steady while the hand is still, quick when it moves: `beta` raises the cutoff with
 * speed. It used to be so small that the filters never opened, and pointing trailed the
 * finger by a seventh of a second. Speeds are in frame heights (or log size) per second.
 */
const SMOOTHING = Object.freeze({
    point:  [1.2, 8, 3],
    size:   [1.0, 1.2, 3],
    across: [1.2, 3, 3]
});
/** @param {keyof SMOOTHING} kind */
export const createHandFilter = (kind) => new OneEuroFilter(30, ...SMOOTHING[kind]);

// By the time a picture has been read the finger is somewhere else, and the next one is a
// while off. How far ahead to look, and from what speed: a hand held still trembles, and
// that must not be carried anywhere. Values fitted to recordings of quick reaches with a
// sudden stop, the case that shows when it is too much (VALIDATION.md).
const LOOK_AHEAD = Object.freeze({ share: 0.5, max: 0.05, fromSpeed: 0.1, fullSpeed: 0.3 });
const SPEED_CUTOFF_HZ = 4;
const NEW_HAND_AFTER = 0.3;     // seconds without a reading

/**
 * The pointing finger: smoothed readings of the camera, carried forward between them.
 * Coordinates are those of the mirrored camera frame, times are in seconds.
 */
export function createPointer() {
    const alongX = createHandFilter('point'), alongY = createHandFilter('point');
    let x = NaN, y = NaN, lastX = 0, lastY = 0, lastT = NaN, vx = 0, vy = 0, sure = 0;
    return {
        /**
         * @param {number} t when the picture was taken, on any steady clock
         * @param {number} frameAspect camera frame width / height
         */
        read(nx, ny, t, frameAspect = 1) {
            if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
            const h = t - lastT;
            if (h > 0 && h < NEW_HAND_AFTER) {
                const k = 1 - Math.exp(-2 * Math.PI * SPEED_CUTOFF_HZ * h);
                vx += k * ((nx - lastX) / h - vx);
                vy += k * ((ny - lastY) / h - vy);
            } else {
                vx = vy = 0;
                alongX.reset();
                alongY.reset();
            }
            sure = smooth01(LOOK_AHEAD.fromSpeed, LOOK_AHEAD.fullSpeed, Math.hypot(vx * frameAspect, vy));
            x = alongX.filter(nx, t);
            y = alongY.filter(ny, t);
            lastX = nx; lastY = ny; lastT = t;
        },
        /**
         * Where the finger is by now.
         * @param {number} age seconds since the last picture was taken
         * @param {{x:number, y:number}} out left alone until there is a reading
         */
        at(age, out) {
            if (Number.isNaN(x)) return out;
            const lead = sure * clamp(age * LOOK_AHEAD.share, 0, LOOK_AHEAD.max);
            out.x = x + vx * lead;
            out.y = y + vy * lead;
            return out;
        }
    };
}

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

/**
 * Finds the faster way to run the recognizer on this device: CPU or GPU.
 *
 * Which one wins depends on the phone, and on how busy the particle field already keeps
 * its GPU, so it is measured. The first choice stays unless it is slow, in which case
 * the other is timed as well and the faster one kept.
 *
 * @module gesture/delegate-trial
 */
export const SLOW_MS = 65;
const WARM_UP = 4;     // the first frames compile shaders and allocate
const SAMPLES = 12;

/** @param {string[]} delegates in order of preference */
export function createDelegateTrial(delegates) {
    let index = 0, seen = 0, times = [], firstMedian = null;
    let settled = delegates.length < 2;
    return {
        get settled() { return settled; },
        /** The other one could not be started: stay with what works. */
        abandon() { settled = true; },
        /**
         * @param {number} ms time the last frame took
         * @returns {string|null} the delegate to change to, or null to carry on
         */
        record(ms) {
            if (settled || ++seen <= WARM_UP) return null;
            times.push(ms);
            if (times.length < SAMPLES) return null;
            const median = times.sort((a, b) => a - b)[SAMPLES >> 1];
            seen = 0; times = [];
            if (index === 0) {
                if (median <= SLOW_MS) { settled = true; return null; }
                firstMedian = median;
                index = 1;
                return delegates[1];
            }
            settled = true;
            return median < firstMedian ? null : delegates[0];
        }
    };
}

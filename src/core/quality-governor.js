/**
 * Adaptive quality governor: decides when to trade resolution and particle count
 * for frame rate, from measured frame times alone.
 *
 * The rule is that quality is only given up while doing so buys frames. A low
 * frame rate has two very different causes that look identical in a single
 * measurement: a GPU that cannot keep up, and a display or browser that caps the
 * rate (a phone in Low Power Mode and a laptop in Energy Saver both run
 * requestAnimationFrame at 30 Hz). So the governor steps down, and if the frame
 * rate has not improved by the time it reaches the floor, it puts the quality back
 * and treats the measured rate as the ceiling.
 *
 * Raising quality is a trial for a similar reason. On a vsynced display a frame that
 * takes 5 ms and one that takes 16 ms both show 60 FPS, so spare capacity cannot be
 * measured, only tested. Raises grow while they keep succeeding. One that costs the
 * frame rate is undone after one window, and the next attempt waits longer each time.
 *
 * Pure: time is passed in and nothing is rendered here, so devices are simulated
 * in `tests/unit/quality-governor.test.js`.
 *
 * @module core/quality-governor
 */
import { clamp } from './math.js';

/** Frame intervals collected to estimate the display's refresh rate. */
export const REFRESH_SAMPLES = 120;
const DEFAULT_REFRESH_HZ = 60;
const MAX_REFRESH_HZ = 144;

/** Frame-rate gain, floor against starting quality, that counts as "it helped". */
export const WORTHWHILE_GAIN = 1.15;

/** Wait after a failed raise; doubles per consecutive failure, up to the maximum. */
export const RAISE_BACKOFF_MS = 60000;
const MAX_RAISE_BACKOFF_MS = 960000;

const FIRST_RAISE = 0.035;
const LARGEST_RAISE = 0.14;

/**
 * Estimate the refresh rate from frame intervals in milliseconds.
 *
 * Uses the 10th percentile rather than the fastest interval: a single early frame
 * after a stall, or a resumed clock, would otherwise read as a 144 Hz panel and put
 * "fast enough to raise quality" permanently out of reach. Below 60 Hz the estimate
 * is only trusted when the cadence is steady and above 45 Hz (a 50 Hz panel); a
 * steady 30 Hz may just be a slow GPU held to every second refresh.
 *
 * @param {number[]} intervals
 * @returns {number} refresh rate in Hz
 */
export function estimateRefreshHz(intervals) {
    if (intervals.length < 12) return DEFAULT_REFRESH_HZ;
    const sorted = [...intervals].sort((a, b) => a - b);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    const fast = 1000 / at(0.1);
    if (fast >= DEFAULT_REFRESH_HZ) return Math.min(fast, MAX_REFRESH_HZ);
    const steady = at(0.9) - at(0.1) < at(0.5) * 0.2;
    return steady && fast > 45 ? fast : DEFAULT_REFRESH_HZ;
}

/**
 * @param {object} o
 * @param {number} o.scale        starting quality, in [minScale, maxScale]
 * @param {number} o.minScale     quality floor
 * @param {number} [o.maxScale]   quality ceiling; 1 is what the tier was planned for
 * @param {number} o.targetFps    frame rate the tier aims for
 * @param {number} o.tolerance    FPS below target that is still acceptable
 * @param {number} o.windowMs     how long to average before each decision
 * @param {number} o.downCooldownMs pause after lowering quality
 * @param {number} o.upCooldownMs   pause after raising quality
 */
export function createQualityGovernor({ scale, minScale, maxScale = 1, targetFps, tolerance, windowMs, downCooldownMs, upCooldownMs }) {
    let current = clamp(scale, minScale, maxScale);
    let frames = 0;
    let windowStart = null;
    let cooldownUntil = -Infinity;
    // Quality and frame rate at the moment the current run of reductions began.
    let descent = null;
    // Frame rate that lowering quality was shown not to improve.
    let cappedFps = Infinity;
    // Quality to go back to if the raise being tried turns out to cost frames.
    let raisedFrom = null;
    let raiseStep = FIRST_RAISE;
    let raiseBackoffMs = RAISE_BACKOFF_MS;
    let raiseBlockedUntil = -Infinity;
    const intervals = [];
    let refreshHz = DEFAULT_REFRESH_HZ;

    function limits() {
        const ceiling = Math.min(refreshHz, cappedFps);
        return {
            low: Math.min(targetFps - tolerance, ceiling * 0.80),
            high: ceiling * 0.94
        };
    }

    function moveTo(next, now, cooldownMs) {
        const value = clamp(next, minScale, maxScale);
        if (value === current) return null;
        current = value;
        cooldownUntil = now + cooldownMs;
        return current;
    }

    function holdRaises(now) {
        raiseStep = FIRST_RAISE;
        raiseBlockedUntil = now + raiseBackoffMs;
        raiseBackoffMs = Math.min(raiseBackoffMs * 2, MAX_RAISE_BACKOFF_MS);
    }

    function resetWindow(now) {
        frames = 0;
        windowStart = now;
    }

    /** Count a rendered frame. `dtMs` is the time since the previous one. */
    function frame(dtMs) {
        frames++;
        if (intervals.length < REFRESH_SAMPLES && dtMs > 2 && dtMs < 50) {
            intervals.push(dtMs);
            if (intervals.length === REFRESH_SAMPLES) refreshHz = estimateRefreshHz(intervals);
        }
    }

    /**
     * Call once per frame.
     * @param {number} now monotonic milliseconds
     * @returns {number|null} the new quality to apply, or null for no change
     */
    function evaluate(now) {
        if (windowStart === null) resetWindow(now);
        const elapsed = now - windowStart;
        if (elapsed < windowMs) return null;
        const fps = frames * 1000 / elapsed;
        resetWindow(now);

        if (raisedFrom !== null) {
            const previous = raisedFrom;
            raisedFrom = null;
            // It was made at full frame rate, so anything less is its doing.
            if (fps < limits().high) {
                holdRaises(now);
                return moveTo(previous, now, downCooldownMs);
            }
            raiseStep = Math.min(raiseStep * 2, LARGEST_RAISE);
            raiseBackoffMs = RAISE_BACKOFF_MS;
        }
        if (now < cooldownUntil) return null;

        // The cap has gone (charger plugged in, tab moved to a faster display).
        if (fps > cappedFps * 1.15) cappedFps = Infinity;

        const { low, high } = limits();
        // Quality above the plan is a bonus, kept only at full frame rate: a phone that
        // slows down as it warms up loses that first.
        if (current > 1 && fps < high) {
            holdRaises(now);
            descent ??= { scale: current, fps };
            return moveTo(Math.max(1, current - LARGEST_RAISE), now, downCooldownMs);
        }
        if (fps < low) {
            if (current > minScale) {
                descent ??= { scale: current, fps };
                return moveTo(current - (fps < low - 10 ? 0.12 : 0.075), now, downCooldownMs);
            }
            if (descent && fps < descent.fps * WORTHWHILE_GAIN) {
                cappedFps = Math.max(fps, descent.fps);
                const restored = descent.scale;
                descent = null;
                return moveTo(restored, now, upCooldownMs);
            }
            return null;
        }
        // Holding the frame rate: the last run of reductions did its job.
        descent = null;
        if (fps <= high || current >= maxScale || now < raiseBlockedUntil) return null;
        raisedFrom = current;
        return moveTo(current + raiseStep, now, upCooldownMs);
    }

    /**
     * Lower quality for a reason other than frame rate (slow gesture inference).
     * @returns {number|null} the new quality to apply, or null for no change
     */
    function stepDown(amount, floor, now, cooldownMs) {
        if (now < cooldownUntil || current <= floor) return null;
        raisedFrom = null;
        return moveTo(Math.max(floor, current - amount), now, cooldownMs);
    }

    return {
        frame,
        evaluate,
        stepDown,
        resetWindow,
        get scale() { return current; },
        /** For diagnostics and tests. */
        snapshot: () => ({ scale: current, refreshHz, cappedFps, ...limits() })
    };
}

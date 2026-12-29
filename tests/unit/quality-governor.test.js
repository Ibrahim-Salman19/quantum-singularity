import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createQualityGovernor, estimateRefreshHz, REFRESH_SAMPLES } from '../../src/core/quality-governor.js';

// The settings main.js uses for a desktop tier.
const DESKTOP = { scale: 1, minScale: 0.58, targetFps: 58, tolerance: 8, windowMs: 2500, downCooldownMs: 3200, upCooldownMs: 2400 };

/**
 * Drives a governor against a simulated device.
 * @param {(scale:number, t:number) => number} frameMs interval between frames
 */
function run(governor, frameMs, seconds, start = 0) {
    let now = start;
    const history = [governor.scale];
    const end = start + seconds * 1000;
    while (now < end) {
        const dt = frameMs(governor.scale, now);
        now += dt;
        governor.frame(dt);
        if (governor.evaluate(now) !== null) history.push(governor.scale);
    }
    return { now, history };
}

// A vsynced display: a frame is shown on the first refresh after it is ready.
const vsynced = (hz, costAtFullQuality) => (scale) =>
    Math.max(1, Math.ceil(costAtFullQuality * scale * scale / (1000 / hz) - 1e-9)) * (1000 / hz);

describe('estimateRefreshHz', () => {
    const steady = (ms, n = REFRESH_SAMPLES) => Array(n).fill(ms);

    test('reads common panels', () => {
        assert.equal(Math.round(estimateRefreshHz(steady(1000 / 60))), 60);
        assert.equal(Math.round(estimateRefreshHz(steady(1000 / 120))), 120);
        assert.equal(Math.round(estimateRefreshHz(steady(1000 / 50))), 50);
    });

    test('REGRESSION: one short frame does not read as a high-refresh panel', () => {
        // The fastest single interval used to win, so a 6 ms frame made a 60 Hz panel
        // look like 144 Hz and quality could never be raised again.
        assert.equal(Math.round(estimateRefreshHz([6, ...steady(1000 / 60)])), 60);
    });

    test('sees a fast panel through dropped frames', () => {
        const mixed = Array.from({ length: REFRESH_SAMPLES }, (_, i) => (i % 3 ? 2 : 1) * 1000 / 120);
        assert.equal(Math.round(estimateRefreshHz(mixed)), 120);
    });

    test('does not mistake a slow GPU for a slow display', () => {
        assert.equal(estimateRefreshHz(steady(1000 / 30)), 60);
        assert.equal(estimateRefreshHz(Array.from({ length: REFRESH_SAMPLES }, (_, i) => 18 + (i % 10))), 60);
    });

    test('falls back to 60 Hz without enough samples, and caps at 144', () => {
        assert.equal(estimateRefreshHz([8, 8, 8]), 60);
        assert.equal(estimateRefreshHz(steady(1000 / 240)), 144);
    });
});

describe('createQualityGovernor', () => {
    test('a device that holds its frame rate is left alone', () => {
        const g = createQualityGovernor(DESKTOP);
        assert.deepEqual(run(g, vsynced(60, 10), 60).history, [1]);
    });

    test('a GPU that is too slow is stepped down until it keeps up, and stays there', () => {
        const g = createQualityGovernor(DESKTOP);
        const slow = vsynced(60, 26);
        run(g, slow, 60);
        assert.ok(g.scale < 0.85, `quality is still ${g.scale}`);
        assert.ok(1000 / slow(g.scale) >= 58, 'the frame rate was not recovered');
    });

    test('REGRESSION: a borderline GPU settles instead of cycling', () => {
        // 60 FPS looks the same with 1 ms to spare and with 12, so quality was raised
        // until frames dropped, cut, then raised again: 44 changes in five minutes,
        // with a quarter of the time spent at 30 FPS.
        const g = createQualityGovernor(DESKTOP);
        const borderline = vsynced(60, 26);
        let slowMs = 0;
        const { history } = run(g, (scale) => {
            const dt = borderline(scale);
            if (dt > 17) slowMs += dt;
            return dt;
        }, 300);
        assert.ok(history.length <= 14, `${history.length - 1} quality changes in five minutes`);
        assert.ok(slowMs < 25000, `${Math.round(slowMs / 1000)} s below the target frame rate`);
    });

    test('REGRESSION: a 30 Hz cap does not cost any quality', () => {
        // Low Power Mode on a phone and Energy Saver on a laptop cap the rate at 30.
        // The governor used to read that as overload and hold the floor forever.
        const g = createQualityGovernor(DESKTOP);
        const capped = () => 1000 / 30;
        const { now } = run(g, capped, 60);
        assert.equal(g.scale, 1);
        assert.deepEqual(run(g, capped, 300, now).history, [1], 'it must not probe again while nothing has changed');
    });

    test('a device still overloaded at the floor keeps the frames it gained', () => {
        const g = createQualityGovernor(DESKTOP);
        run(g, (scale) => 90 * scale, 120);
        assert.equal(g.scale, DESKTOP.minScale);
    });

    test('reacts again once a cap is lifted', () => {
        const g = createQualityGovernor(DESKTOP);
        const { now } = run(g, () => 1000 / 30, 60);
        const uncapped = run(g, () => 1000 / 60, 20, now);
        assert.equal(g.snapshot().cappedFps, Infinity);
        // A real slowdown after that is still acted on.
        run(g, vsynced(60, 26), 60, uncapped.now);
        assert.ok(g.scale < 0.85);
    });

    test('a slowdown below the cap is still treated as overload', () => {
        const g = createQualityGovernor(DESKTOP);
        const { now } = run(g, () => 1000 / 30, 60);
        run(g, (scale) => Math.max(1000 / 30, 70 * scale), 60, now);
        assert.ok(g.scale < 0.8);
    });

    test('quality returns after a temporary slowdown, on a 50 Hz panel too', () => {
        for (const hz of [50, 60, 120]) {
            const g = createQualityGovernor(DESKTOP);
            const healthy = () => 1000 / hz;
            let { now } = run(g, healthy, 10);
            ({ now } = run(g, (scale) => Math.max(1000 / hz, 60 * scale * scale), 25, now));
            assert.ok(g.scale < 1, `${hz} Hz: the slowdown was ignored`);
            run(g, healthy, 180, now);
            assert.equal(g.scale, 1, `${hz} Hz: quality never came back`);
        }
    });

    // What one phone reported: 60 FPS throughout, on a picture 413 pixels wide for a
    // screen of 720.
    test('REGRESSION: a phone with power to spare gets a sharper picture than its tier planned', () => {
        const phone = { scale: 0.9, minScale: 0.58, maxScale: 1.52, targetFps: 50, tolerance: 7, windowMs: 2500, downCooldownMs: 3200, upCooldownMs: 2400 };
        const strong = createQualityGovernor(phone);
        run(strong, vsynced(60, 5), 45);
        assert.equal(strong.scale, 1.52);

        // One that runs out on the way stays at 60 FPS. "Good enough" for the tier is 43,
        // and settling there would trade smoothness for sharpness.
        const weaker = createQualityGovernor(phone);
        const cost = vsynced(60, 11);
        run(weaker, cost, 300);
        assert.ok(weaker.scale > 1 && 1000 / cost(weaker.scale) > 59, `scale ${weaker.scale}`);
    });

    test('extra sharpness is the first thing a phone gives up when it warms up', () => {
        const phone = { scale: 1, minScale: 0.58, maxScale: 1.52, targetFps: 50, tolerance: 7, windowMs: 2500, downCooldownMs: 3200, upCooldownMs: 2400 };
        const g = createQualityGovernor(phone);
        const { now } = run(g, vsynced(60, 5), 60);
        assert.equal(g.scale, 1.52);
        // 48 FPS: fine for the tier's plan, but not a rate to hold for the sake of detail.
        run(g, (scale) => (scale > 1.1 ? 1000 / 48 : 1000 / 60), 30, now);
        assert.ok(g.scale <= 1.1 && g.scale >= 1, `scale ${g.scale}`);
    });

    test('never leaves its range', () => {
        const g = createQualityGovernor({ ...DESKTOP, scale: 5 });
        assert.equal(g.scale, 1);
        for (const h of run(g, () => 200, 120).history) assert.ok(h >= DESKTOP.minScale && h <= 1);
    });

    test('stepDown respects its floor and the cooldown', () => {
        const g = createQualityGovernor(DESKTOP);
        assert.equal(g.stepDown(0.055, 0.62, 1000, 2500), 0.945);
        assert.equal(g.stepDown(0.055, 0.62, 2000, 2500), null);
        for (let t = 4000; t < 60000; t += 3000) g.stepDown(0.055, 0.62, t, 2500);
        assert.equal(g.scale, 0.62);
    });

    test('time spent paused is not counted as slow frames', () => {
        const g = createQualityGovernor(DESKTOP);
        const { now } = run(g, () => 1000 / 60, 10);
        g.resetWindow(now + 60000);
        assert.deepEqual(run(g, () => 1000 / 60, 10, now + 60000).history, [1]);
    });
});

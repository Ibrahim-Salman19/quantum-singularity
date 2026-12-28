import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { REACH, createGrip, createHandFilter, createPointer, handToScreen, palmCenter } from '../../src/gesture/controls.js';
import { COVERED_MS, RESTING_MS, createAttention, handBounds } from '../../src/gesture/attention.js';
import { SLOW_MS, createDelegateTrial } from '../../src/gesture/delegate-trial.js';
import { firstWorking, openRecognizer, recognize, withTimeout } from '../../src/gesture/recognizer.js';

const screen = (x, y, frame, view) => {
    const out = { set(a, b) { this.x = a; this.y = b; } };
    handToScreen(x, y, frame, view, out);
    return { x: out.x, y: out.y };
};
const near = (actual, expected, within = 1e-9) => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);

describe('pointing: camera frame -> screen', () => {
    const FRAMES = { landscape: 4 / 3, wide: 16 / 9, portrait: 3 / 4 };
    const VIEWS = { phone: 360 / 702, 'phone on its side': 702 / 360, desktop: 16 / 10 };

    for (const [f, frame] of Object.entries(FRAMES)) {
        for (const [v, view] of Object.entries(VIEWS)) {
            test(`every corner of the screen is in reach with the hand in frame: ${f} camera, ${v}`, () => {
                const left = REACH.centerX - REACH.width / 2, right = REACH.centerX + REACH.width / 2;
                const top = REACH.centerY - REACH.height / 2, bottom = REACH.centerY + REACH.height / 2;
                for (const [p, x, y] of [[screen(left, top, frame, view), -1, 1], [screen(right, bottom, frame, view), 1, -1]]) {
                    near(p.x, x); near(p.y, y);
                }
            });

            test(`a hand moves the same distance on screen in every direction: ${f} camera, ${v}`, () => {
                const c = screen(REACH.centerX, REACH.centerY, frame, view);
                near(c.x, 0); near(c.y, 0);
                // 1 % of the frame's height, once across and once down, in screen heights.
                const across = screen(REACH.centerX + 0.01 / frame, REACH.centerY, frame, view).x * view;
                const down = -screen(REACH.centerX, REACH.centerY + 0.01, frame, view).y;
                near(across, down);
            });
        }
    }

    test('right is right and up is up, and nothing leaves the screen', () => {
        assert.ok(screen(0.6, 0.4, 4 / 3, 1).x > 0);
        assert.ok(screen(0.5, 0.3, 4 / 3, 1).y > 0);
        assert.deepEqual(screen(-3, 9, 4 / 3, 1), { x: -1, y: -1 });
    });

    test('an unknown frame or view shape does not break it', () => {
        for (const bad of [0, NaN, undefined]) {
            const p = screen(0.6, 0.6, bad, bad);
            assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
        }
    });

    test('the palm centre is null until its three points are there', () => {
        const out = { x: 0, y: 0 }, lm = [];
        assert.equal(palmCenter(null, out), null);
        assert.equal(palmCenter(lm, out), null);
        lm[0] = { x: 0, y: 0 }; lm[5] = { x: 3, y: 0 }; lm[17] = { x: 0, y: 3 };
        assert.deepEqual(palmCenter(lm, out), { x: 1, y: 1 });
    });
});

describe('smoothing of the pointing finger', () => {
    // Landmarks of a hand held still wander by about 0.2 % of the frame.
    const follow = (path, hz = 24) => {
        const filter = createHandFilter('point');
        let seed = 7;
        const noise = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648 - 0.5) * 0.007; };
        const out = [];
        for (let i = 0; i < hz * 2; i++) { const t = i / hz; out.push({ t, x: filter.filter(path(t) + noise(), t) }); }
        return out;
    };

    test('REGRESSION: a quick move arrives quickly', () => {
        // Half the frame in a quarter of a second, starting at 1 s.
        const out = follow((t) => 0.25 + 0.5 * Math.min(1, Math.max(0, (t - 1) / 0.25)));
        const arrived = out.find((s) => s.x > 0.70).t - 1;
        assert.ok(arrived < 0.34, `took ${arrived.toFixed(3)} s for a 0.25 s move`);
    });

    test('a hand held still keeps the point still', () => {
        const settled = follow(() => 0.5).filter((s) => s.t > 0.5).map((s) => s.x);
        const wander = Math.max(...settled) - Math.min(...settled);
        assert.ok(wander < 0.0045, `wandered ${wander.toFixed(4)} of the frame`);
    });
});

describe('the pointing finger between readings of the camera', () => {
    const HZ = 14, TRIP = 0.065;
    // A reach of 0.45 s that starts and stops smoothly, as an arm does.
    const reach = (t) => { const u = Math.min(1, Math.max(0, (t - 1) / 0.45)); return 0.3 + 0.2 * u ** 3 * (10 - 15 * u + 6 * u * u); };
    // What is on screen at 60 frames a second, with readings that come back late.
    const watch = (path, { noise = 0, look = true } = {}) => {
        const pointer = createPointer(), out = { x: 0, y: 0 }, seen = [];
        let seed = 7, next = 0, taken = 0;
        const shake = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648 - 0.5) * noise; };
        for (let frame = 0; frame < 150; frame++) {
            const t = frame / 60;
            while (next / HZ + TRIP <= t) { taken = next++ / HZ; pointer.read(path(taken) + shake(), 0.5 + shake(), taken); }
            if (next) seen.push({ t, x: pointer.at(look ? t - taken : 0, out).x });
        }
        return seen;
    };
    const meanError = (seen) => { const s = seen.filter((p) => p.t > 1 && p.t < 1.6); return s.reduce((sum, p) => sum + Math.abs(p.x - reach(p.t)), 0) / s.length; };

    test('REGRESSION: it keeps closer to a moving hand than the readings alone', () => {
        const ahead = meanError(watch(reach)), behind = meanError(watch(reach, { look: false }));
        assert.ok(ahead < behind * 0.75, `${ahead.toFixed(4)} against ${behind.toFixed(4)}`);
    });

    test('it does not run past a hand that stops', () => {
        const furthest = Math.max(...watch(reach).map((p) => p.x));
        assert.ok(furthest < 0.5 + 0.2 * 0.06, `went to ${furthest.toFixed(3)} of 0.5`);
    });

    test('trembling is not carried forward', () => {
        const range = (seen) => { const x = seen.filter((p) => p.t > 0.8).map((p) => p.x); return Math.max(...x) - Math.min(...x); };
        const still = () => 0.5;
        assert.ok(range(watch(still, { noise: 0.004 })) <= range(watch(still, { noise: 0.004, look: false })) * 1.1);
    });

    test('a hand that comes back starts where it is, and missing readings change nothing', () => {
        const pointer = createPointer(), out = { x: 9, y: 9 };
        assert.deepEqual(pointer.at(0.1, out), { x: 9, y: 9 });
        pointer.read(0.2, 0.2, 0);
        pointer.read(0.3, 0.2, 0.05);
        pointer.read(NaN, 0.2, 0.1);
        pointer.read(0.8, 0.7, 2);
        assert.deepEqual(pointer.at(0.1, out), { x: 0.8, y: 0.7 });
    });
});

describe('holding a value by hand', () => {
    const grip = (o) => createGrip({ min: 0, max: 10, gain: 10, deadZone: 0.1, ...o });

    test('REGRESSION: taking hold does not change the value, wherever the hand is', () => {
        for (const position of [-5, 0, 0.3, 40]) assert.equal(grip().move(position, 4), 4);
    });

    test('a hand that hardly moves leaves the value alone', () => {
        const g = grip();
        g.move(1, 4);
        assert.equal(g.move(1.09, 4), 4);
        assert.equal(g.move(0.91, 4), 4);
    });

    test('then the value follows the distance moved, smoothly from the edge of the dead zone', () => {
        const g = grip();
        g.move(1, 4);
        near(g.move(1.11, 4), 4.1);
        near(g.move(1.4, 4), 7);
        near(g.move(0.7, 7), 2);
    });

    test('at the limit it slides, so turning back answers at once', () => {
        const g = grip();
        g.move(0, 4);
        assert.equal(g.move(5, 4), 10);
        near(g.move(4.9, 10), 9);
    });

    test('works the same when moving up lowers the value', () => {
        const g = grip({ gain: -10 });
        g.move(0, 4);
        near(g.move(0.3, 4), 2);
        assert.equal(g.move(3, 2), 0);
        near(g.move(2.9, 0), 1);
    });

    test('letting go and taking hold again starts from the value as it is', () => {
        const g = grip();
        g.move(0, 4); g.move(0.5, 4);
        assert.equal(g.active, true);
        g.release();
        assert.equal(g.active, false);
        assert.equal(g.move(0.9, 8), 8);
    });

    test('an unreadable position changes nothing', () => {
        const g = grip();
        assert.equal(g.move(NaN, 4), 4);
        assert.equal(g.active, false);
    });
});

describe('looking past a resting hand', () => {
    const resting = { raised: 0, bounds: { x: 0.2, y: 0.5, width: 0.2, height: 0.4 } };
    const raised = { raised: 1, bounds: { x: 0.6, y: 0.2, width: 0.2, height: 0.4 } };

    test('a raised hand is never covered', () => {
        const a = createAttention();
        for (let t = 0; t < 5000; t += 40) assert.equal(a.see(raised, t), null);
    });

    test('a resting hand is covered once it has rested for a moment, with room around it', () => {
        const a = createAttention();
        assert.equal(a.see(resting, 0), null);
        assert.equal(a.see(resting, RESTING_MS - 1), null);
        const area = a.see(resting, RESTING_MS);
        near(area.x, 0.13); near(area.y, 0.36); near(area.width, 0.34); near(area.height, 0.64);
        assert.equal(a.covered, area);
    });

    test('lowering the hand for an instant does not cover it', () => {
        const a = createAttention();
        a.see(resting, 0); a.see(raised, 200);
        assert.equal(a.see(resting, 250), null);
        assert.equal(a.see(resting, 250 + RESTING_MS - 1), null);
    });

    test('stays covered while looking, and is uncovered when the other hand is found', () => {
        const a = createAttention();
        a.see(resting, 0); a.see(resting, 400);
        assert.ok(a.see(null, 500));
        assert.equal(a.see(raised, 600), null);
    });

    test('is uncovered after a while when there is no other hand', () => {
        const a = createAttention();
        a.see(resting, 0); a.see(resting, 400);
        assert.ok(a.see(null, 400 + COVERED_MS - 1));
        assert.equal(a.see(null, 400 + COVERED_MS), null);
    });

    test('reset forgets it', () => {
        const a = createAttention();
        a.see(resting, 0); a.see(resting, 400); a.reset();
        assert.equal(a.covered, null);
    });

    test('bounds skip missing points, and there are none without points', () => {
        assert.deepEqual(handBounds([{ x: 0.5, y: 0.25 }, null, { x: 0.25, y: 0.75 }]), { x: 0.25, y: 0.25, width: 0.25, height: 0.5 });
        assert.equal(handBounds([]), null);
        assert.equal(handBounds(null), null);
    });
});

describe('choosing between CPU and GPU', () => {
    const run = (trial, ms, frames = 60) => {
        for (let i = 0; i < frames; i++) { const next = trial.record(ms); if (next) return next; }
        return null;
    };

    test('a fast first choice is kept without trying the other', () => {
        const trial = createDelegateTrial(['CPU', 'GPU']);
        assert.equal(run(trial, SLOW_MS), null);
        assert.equal(trial.settled, true);
    });

    test('slow first frames alone do not count against it', () => {
        const trial = createDelegateTrial(['CPU', 'GPU']);
        for (let i = 0; i < 3; i++) trial.record(3000);
        assert.equal(run(trial, 20), null);
    });

    test('a slow first choice is compared with the other, and the faster one wins', () => {
        const better = createDelegateTrial(['CPU', 'GPU']);
        assert.equal(run(better, 120), 'GPU');
        assert.equal(run(better, 40), null);
        assert.equal(better.settled, true);

        const worse = createDelegateTrial(['CPU', 'GPU']);
        assert.equal(run(worse, 120), 'GPU');
        assert.equal(run(worse, 300), 'CPU');
        assert.equal(run(worse, 300), null);
    });

    test('nothing to compare with one choice, or once the other failed to start', () => {
        assert.equal(run(createDelegateTrial(['CPU']), 500), null);
        const trial = createDelegateTrial(['CPU', 'GPU']);
        run(trial, 120); trial.abandon();
        assert.equal(run(trial, 500), null);
    });
});

describe('opening the recognizer', () => {
    const realFetch = globalThis.fetch, realWarn = console.warn;
    afterEach(() => { globalThis.fetch = realFetch; console.warn = realWarn; });
    const model = new Uint8Array([1, 2, 3]);

    const setUp = ({ hostUp = () => true, delegateWorks = () => true } = {}) => {
        const opened = [];
        console.warn = () => {};
        globalThis.fetch = async (url) => new Response('x', { status: hostUp(url) ? 200 : 503 });
        const library = {
            FilesetResolver: { forVisionTasks: async (root, asModule) => ({ wasmLoaderPath: `${root}/loader.js`, asModule }) },
            GestureRecognizer: {
                createFromOptions: async (files, options) => {
                    opened.push({ files, options });
                    if (!delegateWorks(options.baseOptions.delegate)) throw new Error('no such delegate');
                    return { options };
                }
            }
        };
        return { opened, open: (delegates) => openRecognizer({ library, wasmRoots: ['https://a', 'https://b'], model, delegates, asModule: true }) };
    };

    test('uses the first mirror and the first delegate when they work', async () => {
        const { opened, open } = setUp();
        const { delegate } = await open(['GPU', 'CPU']);
        assert.equal(delegate, 'GPU');
        assert.equal(opened.length, 1);
        assert.equal(opened[0].files.wasmLoaderPath, 'https://a/loader.js');
        assert.equal(opened[0].files.asModule, true);
    });

    test('REGRESSION: a mirror that is down is passed over', async () => {
        const { opened, open } = setUp({ hostUp: (url) => url.startsWith('https://b') });
        await open(['CPU']);
        assert.deepEqual(opened.map((o) => o.files.wasmLoaderPath), ['https://b/loader.js']);
    });

    test('falls back to the other delegate, with a fresh copy of the model each time', async () => {
        const { opened, open } = setUp({ delegateWorks: (name) => name === 'CPU' });
        assert.equal((await open(['GPU', 'CPU'])).delegate, 'CPU');
        const [first, second] = opened.map((o) => o.options.baseOptions.modelAssetBuffer);
        assert.notEqual(first, second);
        assert.notEqual(first, model);
        assert.deepEqual([...second], [...model]);
    });

    test('says why when nothing works', async () => {
        await assert.rejects(setUp({ hostUp: () => false }).open(['CPU']), /HTTP 503/);
        await assert.rejects(firstWorking([]), /Nothing to try/);
        await assert.rejects(firstWorking([() => Promise.reject({ type: 'error' })]), /could not be loaded/);
    });

    test('a promise that never settles is given up on', async () => {
        await assert.rejects(withTimeout(new Promise(() => {}), 'Host', 5), { name: 'TimeoutError', message: 'Host timed out' });
        assert.equal(await withTimeout(Promise.resolve(3), 'Host', 1000), 3);
    });
});

describe('reading a frame', () => {
    test('the frame goes in as it is, or with the covered area painted over', () => {
        const drawn = [];
        globalThis.OffscreenCanvas = class {
            constructor(width, height) { this.width = width; this.height = height; }
            getContext() { return { canvas: this, drawImage: () => drawn.push('frame'), fillRect: (...r) => drawn.push(r) }; }
        };
        try {
            const seen = [];
            const recognizer = { recognizeForVideo: (image, t) => { seen.push([image, t]); return { landmarks: [1], worldLandmarks: [2], gestures: [3], handedness: [4] }; } };
            const frame = { width: 200, height: 100 };
            const { ms, ...result } = recognize(recognizer, frame, 40, null);
            assert.ok(ms >= 0);
            assert.deepEqual(result, { landmarks: [1], worldLandmarks: [2], gestures: [3] });
            assert.equal(seen[0][0], frame);

            recognize(recognizer, frame, 80, { x: 0.5, y: 0.25, width: 0.25, height: 0.5 });
            assert.notEqual(seen[1][0], frame);
            assert.deepEqual(drawn, ['frame', [100, 25, 50, 50]]);

            // The camera may change resolution while running.
            recognize(recognizer, { width: 400, height: 100 }, 120, { x: 0, y: 0, width: 1, height: 1 });
            assert.equal(seen[2][0].width, 400);
        } finally { delete globalThis.OffscreenCanvas; }
    });
});

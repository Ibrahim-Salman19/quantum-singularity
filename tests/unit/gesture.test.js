import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { POSES, makeHand } from '../fixtures/hand-poses.mjs';
import {
    GESTURE_NAMES, geometryGestureScores, mediaPipeGestureScores, fuseGestureScores
} from '../../src/gesture/classifier.js';
import { createGestureStateMachine, GESTURE_THRESHOLDS } from '../../src/gesture/state-machine.js';

const geom = (pose) => geometryGestureScores(pose.normalized, pose.world);

describe('geometry classifier', () => {
    test('open palm scores highest for Open_Palm', () => {
        const s = geom(POSES.openPalm());
        assert.ok(s.Open_Palm > 0.80);
        assert.ok(s.Open_Palm > s.Pointing_Up && s.Open_Palm > s.Victory);
    });

    test('pointing index scores highest for Pointing_Up', () => {
        const s = geom(POSES.point());
        assert.ok(s.Pointing_Up > 0.70);
        assert.ok(s.Pointing_Up > s.Open_Palm && s.Pointing_Up > s.Victory);
    });

    test('victory sign scores highest for Victory', () => {
        const s = geom(POSES.victory());
        assert.ok(s.Victory > 0.70);
        assert.ok(s.Victory > s.Open_Palm && s.Victory > s.Pointing_Up);
    });

    test('a closed fist matches no gesture', () => {
        const s = geom(POSES.fist());
        assert.ok(s.Open_Palm < 0.45);
        assert.ok(s.Victory < 0.60);
    });

    // On photographs, half of the people asked for two raised fingers hold them together.
    test('two fingers held together count as a V as well', () => {
        assert.ok(geom(POSES.twoTogether()).Victory > 0.9);
    });

    test('open palm and victory are separated by a comfortable margin', () => {
        const palm = geom(POSES.openPalm()), vic = geom(POSES.victory());
        assert.ok(palm.Open_Palm - palm.Victory > 0.15);
        assert.ok(vic.Victory - vic.Open_Palm > 0.15);
    });

    // Reaching the left or right of the screen turns the whole hand. This used to cost a
    // sideways finger its score, which made the sides of the screen hard to reach.
    test('pointing sideways is as good as pointing up; pointing down is not a command', () => {
        const point = { thumb: 0.75, index: 0, middle: 1, ring: 1, pinky: 1 };
        const up = geom(makeHand(point)).Pointing_Up;
        for (const tilt of [Math.PI / 2, -Math.PI / 2]) {
            assert.ok(Math.abs(geom(makeHand({ ...point, tilt })).Pointing_Up - up) < 0.02);
        }
        assert.ok(geom(makeHand({ ...point, tilt: Math.PI })).Pointing_Up < 0.05);
    });

    // Landmarks have y growing downwards. The classifier once assumed the opposite, and
    // so did these fixtures: raising the finger cost points and nothing here noticed.
    test('REGRESSION: a hand hanging at rest is not an open palm', () => {
        const open = { spread: 0.55 };
        assert.ok(geom(makeHand(open)).Open_Palm > 0.9);
        assert.equal(geom(makeHand(open)).raised, 1);
        assert.equal(geom(makeHand({ ...open, tilt: Math.PI })).Open_Palm, 0);
        assert.equal(geom(makeHand({ ...open, tilt: Math.PI })).raised, 0);
    });

    test('REGRESSION: a hand around a phone or against a cheek is not a palm, a tilted palm is', () => {
        const open = { thumb: 0, index: 0, middle: 0, ring: 0, pinky: 0, spread: 0.3 };
        const across = geom(makeHand({ ...open, tilt: 62 * Math.PI / 180 }));
        const tilted = geom(makeHand({ ...open, tilt: 35 * Math.PI / 180 }));
        assert.ok(across.Open_Palm < GESTURE_THRESHOLDS.GESTURE_HOLD, `across ${across.Open_Palm}`);
        assert.ok(tilted.Open_Palm > 0.9, `tilted ${tilted.Open_Palm}`);
    });

    test('REGRESSION: a thumb seen to be out rules out a V, whatever depth the model gives it', () => {
        const pose = { index: 0, middle: 0, ring: 1, pinky: 1, spread: 1 };
        const seen = makeHand({ ...pose, thumb: 0 }).normalized, guessed = makeHand({ ...pose, thumb: 0.8 }).world;
        const { Victory } = geometryGestureScores(seen, guessed);
        assert.ok(Victory < GESTURE_THRESHOLDS.GESTURE_HOLD, `V ${Victory}`);
    });

    test('REGRESSION: three fingers drawn as four, the extra one on its neighbour, are not a palm', () => {
        const pose = { index: 0, middle: 0, ring: 0, pinky: 0, spread: 0.55 };
        const palmOf = (hand) => geometryGestureScores(hand.normalized, hand.world).Open_Palm;
        const drawnOver = (hand) => {
            const n = hand.normalized;
            n[20] = { ...n[16], x: n[16].x + 0.01, y: n[16].y + 0.03 };
            return hand;
        };
        const folded = { ...pose, thumb: 1 };
        assert.ok(palmOf(drawnOver(makeHand(folded))) < GESTURE_THRESHOLDS.GESTURE_HOLD, 'three read as a palm');
        assert.ok(palmOf(makeHand(folded)) > 0.9, 'a palm with the thumb tucked in was lost');
        assert.ok(palmOf(drawnOver(makeHand({ ...pose, thumb: 0 }))) > 0.8, 'a palm with the fingers together was lost');
    });

    test('three raised fingers are neither a palm nor a V', () => {
        const three = geom(makeHand({ thumb: 1, index: 0, middle: 0, ring: 0, pinky: 1, spread: 0.55 }));
        const withThumb = geom(makeHand({ thumb: 0, index: 0, middle: 0, ring: 1, pinky: 1, spread: 1 }));
        for (const s of [three, withThumb]) {
            for (const name of GESTURE_NAMES) assert.ok(s[name] < GESTURE_THRESHOLDS.GESTURE_ACTIVATE, `${name} ${s[name]}`);
        }
    });

    // MediaPipe divides x by the frame's width and y by its height, so on a 16:9 frame a
    // tilted hand arrives squashed.
    test('scores do not depend on the shape of the camera frame', () => {
        const hand = makeHand({ thumb: 0.75, index: 0, middle: 1, ring: 1, pinky: 1, tilt: 0.7 });
        const square = geometryGestureScores(hand.normalized, hand.world, 1);
        const wide = geometryGestureScores(
            hand.normalized.map((p) => ({ x: p.x / (16 / 9), y: p.y, z: p.z / (16 / 9) })), hand.world, 16 / 9);
        for (const key of Object.keys(square)) assert.ok(Math.abs(square[key] - wide[key]) < 1e-9, key);
    });

    test('shape scores are scale invariant (near vs far hand)', () => {
        const pose = { index: 0, middle: 1, ring: 1, pinky: 1, thumb: 0.75 };
        const near = geom(makeHand({ ...pose, scale: 1.5 }));
        const far = geom(makeHand({ ...pose, scale: 0.6 }));
        assert.ok(Math.abs(near.Pointing_Up - far.Pointing_Up) < 0.08);
    });

    test('handScale grows monotonically with apparent size (drives palm zoom)', () => {
        const values = [0.6, 0.9, 1.2, 1.6].map((scale) => geom(makeHand({ spread: 0.55, scale })).handScale);
        for (let i = 1; i < values.length; i++) assert.ok(values[i] > values[i - 1]);
    });

    test('turning or tipping the hand hardly changes its size, so it does not zoom', () => {
        const size = (o) => geom(makeHand({ spread: 0.55, ...o })).handScale;
        for (const turned of [{ roll: 0.7 }, { roll: -0.7 }, { roll: 1.2 }, { tilt: 0.6 }]) {
            assert.ok(Math.abs(Math.log(size(turned) / size({}))) < 0.13, JSON.stringify(turned));
        }
    });

    test('an open hand seen edge-on is not a palm', () => {
        assert.ok(geom(makeHand({ spread: 0.55, roll: Math.PI / 2 })).Open_Palm < 0.1);
    });

    test('works from normalized landmarks alone (no world landmarks)', () => {
        const s = geometryGestureScores(POSES.openPalm().normalized, undefined);
        assert.ok(s.Open_Palm > 0.8 && s.Open_Palm > s.Pointing_Up);
    });

    test('malformed input never throws or yields NaN', () => {
        const cases = [
            [null, null], [[], []], [new Array(21).fill(null), null],
            [new Array(5).fill({ x: 0, y: 0, z: 0 }), null],
            [new Array(21).fill({ x: 0, y: 0, z: 0 }), new Array(21).fill({ x: 0, y: 0, z: 0 })]
        ];
        for (const [n, w] of cases) {
            const s = geometryGestureScores(n, w);
            for (const v of Object.values(s)) assert.ok(Number.isFinite(v));
        }
    });

    test('a single occluded joint degrades gracefully', () => {
        const pose = POSES.openPalm();
        pose.world[7] = null; pose.normalized[7] = null;
        const s = geom(pose);
        assert.ok(s.Open_Palm > 0.6, `open palm collapsed to ${s.Open_Palm}`);
    });
});

describe('MediaPipe score adapter', () => {
    test('maps our three labels and keeps the max per label', () => {
        const ml = mediaPipeGestureScores([
            { categoryName: 'Victory', score: 0.4 },
            { categoryName: 'Victory', score: 0.7 },
            { categoryName: 'Open_Palm', score: 0.1 }
        ]);
        assert.equal(ml.Victory, 0.7);
        assert.equal(ml.Open_Palm, 0.1);
        assert.equal(ml.Pointing_Up, 0);
    });

    test('labels that are not ours are dropped', () => {
        const ml = mediaPipeGestureScores([{ categoryName: 'Closed_Fist', score: 0.93 }, { categoryName: 'None', score: 0.9 }]);
        assert.deepEqual({ ...ml }, { Pointing_Up: 0, Open_Palm: 0, Victory: 0 });
    });

    test('prototype keys cannot pollute the score map', () => {
        const ml = mediaPipeGestureScores([
            { categoryName: 'constructor', score: 0.99 },
            { categoryName: '__proto__', score: 0.99 },
            { categoryName: 'Victory', score: 0.7 }
        ]);
        assert.equal(ml.Victory, 0.7);
        assert.deepEqual(Object.keys(ml).sort(), ['Open_Palm', 'Pointing_Up', 'Victory']);
    });

    test('clears state between calls and tolerates junk input', () => {
        mediaPipeGestureScores([{ categoryName: 'Victory', score: 0.9 }]);
        const ml = mediaPipeGestureScores(undefined);
        assert.deepEqual({ ...ml }, { Pointing_Up: 0, Open_Palm: 0, Victory: 0 });
        assert.doesNotThrow(() => mediaPipeGestureScores([null, {}, { categoryName: 'Victory', score: NaN }]));
    });
});

describe('fusion', () => {
    const NO_OPINION = { Pointing_Up: 0, Open_Palm: 0, Victory: 0 };

    test('a clear shape needs no agreement: the trained classifier answers None for most real poses', () => {
        const fused = fuseGestureScores({ Pointing_Up: 0.9, Open_Palm: 0.1, Victory: 0.1 }, NO_OPINION);
        assert.equal(fused.Pointing_Up, 0.9);
    });

    test('a confident trained classifier lifts a shape that is half there', () => {
        const fused = fuseGestureScores(
            { Pointing_Up: 0.45, Open_Palm: 0.2, Victory: 0.2 },
            { Pointing_Up: 0.96, Open_Palm: 0.01, Victory: 0.01 }
        );
        assert.ok(fused.Pointing_Up > GESTURE_THRESHOLDS.GESTURE_ACTIVATE);
    });

    test('a palm lifted that way is clear enough to start', () => {
        const fused = fuseGestureScores({ ...NO_OPINION, Open_Palm: 0.45 }, { ...NO_OPINION, Open_Palm: 0.96 });
        assert.ok(fused.Open_Palm >= GESTURE_THRESHOLDS.PALM_CLEAR);
    });

    test('it cannot invent a gesture the shape contradicts, nor lift one it doubts', () => {
        assert.equal(fuseGestureScores({ ...NO_OPINION, Victory: 0.1 }, { ...NO_OPINION, Victory: 0.99 }).Victory, 0.1);
        assert.equal(fuseGestureScores({ ...NO_OPINION, Victory: 0.5 }, { ...NO_OPINION, Victory: 0.6 }).Victory, 0.5);
    });

    test('outputs stay in [0, 1] for any input', () => {
        for (const [g, ml] of [[{ Pointing_Up: 9, Open_Palm: -9, Victory: NaN }, {}], [null, null]]) {
            const fused = fuseGestureScores(g, ml);
            for (const name of GESTURE_NAMES) assert.ok(fused[name] >= 0 && fused[name] <= 1);
        }
    });
});

describe('end to end: synthetic hand -> stable gesture', () => {
    for (const [pose, expected] of [['openPalm', 'Open_Palm'], ['point', 'Pointing_Up'], ['victory', 'Victory']]) {
        test(`${pose} held for 300 ms activates ${expected}, with or without the trained classifier`, () => {
            const hand = POSES[pose]();
            for (const categories of [[{ categoryName: expected, score: 0.8 }], [{ categoryName: 'None', score: 0.9 }]]) {
                const sm = createGestureStateMachine();
                let out;
                for (let t = 1; t <= 300; t += 40) out = sm.update(fuseGestureScores(geom(hand), mediaPipeGestureScores(categories)), t);
                assert.equal(out.gesture, expected);
            }
        });
    }

    test('a fist never activates anything', () => {
        const sm = createGestureStateMachine();
        const hand = POSES.fist();
        for (let t = 1; t <= 1000; t += 40) {
            assert.equal(sm.update(fuseGestureScores(geom(hand), mediaPipeGestureScores([])), t).gesture, null);
        }
    });
});

describe('temporal state machine', () => {
    const POINT = { Pointing_Up: 0.95, Open_Palm: 0, Victory: 0 };
    const NONE = { Pointing_Up: 0, Open_Palm: 0, Victory: 0 };
    let sm, t;
    const feed = (scores, ms, step = 40) => {
        let last;
        const end = t + ms;
        while (t <= end) { last = sm.update(scores, t); t += step; }
        return last;
    };
    beforeEach(() => { sm = createGestureStateMachine(); t = 1000; });

    test('a sustained confident score activates', () => {
        assert.equal(feed(POINT, 400).gesture, 'Pointing_Up');
    });

    test('REGRESSION: a blurred hand that only nearly looks like a palm never starts one', () => {
        assert.equal(feed({ ...NONE, Open_Palm: 0.78 }, 2000).gesture, null);
        assert.equal(feed({ ...NONE, Open_Palm: 0.90 }, 400).gesture, 'Open_Palm');
    });

    test('nor does it take over from another gesture, but a palm already held is kept', () => {
        feed({ ...NONE, Victory: 0.95 }, 400);
        assert.equal(feed({ ...NONE, Victory: 0.60, Open_Palm: 0.78 }, 1000).gesture, 'Victory');
        assert.equal(feed({ ...NONE, Victory: 0.60, Open_Palm: 0.95 }, 400).gesture, 'Open_Palm');
        assert.equal(feed({ ...NONE, Open_Palm: 0.60 }, 1000).gesture, 'Open_Palm');
    });

    test('a single-frame spike does not activate', () => {
        sm.update(NONE, t);
        sm.update({ Pointing_Up: 1, Open_Palm: 0, Victory: 0 }, t + 40);
        assert.equal(sm.update(NONE, t + 80).gesture, null);
    });

    test('an active gesture releases when its score collapses', () => {
        assert.equal(feed(POINT, 400).gesture, 'Pointing_Up');
        assert.equal(feed(NONE, 600).gesture, null);
    });

    test('REGRESSION: a flickering challenger cannot block release', () => {
        feed(POINT, 440);
        assert.equal(sm.snapshot().active, 'Pointing_Up');
        for (let i = 0; i < 40; i++) {
            sm.update({ Pointing_Up: 0, Open_Palm: i % 2 ? 0.98 : 0.2, Victory: 0 }, t);
            t += 40;
        }
        assert.notEqual(sm.snapshot().active, 'Pointing_Up');
    });

    test('holds through a brief tracking dropout', () => {
        feed(POINT, 440);
        sm.update(NONE, t); t += 40;
        sm.update(NONE, t); t += 40;
        sm.update(POINT, t);
        assert.equal(sm.snapshot().active, 'Pointing_Up');
    });

    test('switching requires a clear margin over the incumbent', () => {
        feed(POINT, 440);
        feed({ Pointing_Up: 0.90, Open_Palm: 0.93, Victory: 0 }, 440);
        assert.equal(sm.snapshot().active, 'Pointing_Up');
        feed({ Pointing_Up: 0.05, Open_Palm: 0.99, Victory: 0 }, 440);
        assert.equal(sm.snapshot().active, 'Open_Palm');
    });

    test('an ambiguous tie between two gestures never activates', () => {
        const out = feed({ Pointing_Up: 0.9, Open_Palm: 0.88, Victory: 0 }, 1000);
        assert.equal(out.gesture, null);
    });

    test('debounce timing is frame-rate independent (12 Hz vs 30 Hz)', () => {
        for (const step of [83, 33]) {
            sm.reset(); t = 1000;
            assert.equal(feed(POINT, 300, step).gesture, 'Pointing_Up', `step ${step} ms`);
        }
    });

    test('a single sample never confirms a gesture, even after a long gap', () => {
        sm.update(NONE, t);
        // 10 s later (tab hidden, or inference stalled): the EMA saturates in one step,
        // but one frame of evidence must still not be enough to confirm.
        assert.equal(sm.update(POINT, t + 10000).gesture, null);
        assert.equal(sm.update(POINT, t + 10040).gesture, 'Pointing_Up');
    });

    test('confirms within 250 ms at the 8 Hz ultra-low inference floor', () => {
        // Sample 1 only lifts the EMA to ~0.5; samples 2 and 3 are the two agreeing
        // candidate samples. 12 Hz also takes three samples, so latency scales with
        // the sample period instead of collapsing to a single frame.
        assert.equal(sm.update(POINT, t).gesture, null);
        assert.equal(sm.update(POINT, t + 125).gesture, null);
        assert.equal(sm.update(POINT, t + 250).gesture, 'Pointing_Up');
    });

    test('a spurious single frame between misses at 8 Hz does not activate', () => {
        for (let i = 0; i < 20; i++) {
            const scores = i % 3 === 1 ? POINT : NONE;
            assert.equal(sm.update(scores, t).gesture, null, `frame ${i}`);
            t += 125;
        }
    });

    test('reports the displayed confidence to the UI and zeroes it on reset', () => {
        const bars = [];
        const m = createGestureStateMachine({ onBar: (v) => bars.push(v) });
        m.update(POINT, 1000);
        m.update(POINT, 1040);
        assert.ok(bars.at(-1) > bars[0] && bars.at(-1) <= 1);
        m.reset();
        assert.equal(bars.at(-1), 0);
    });

    test('snapshot() returns a copy, not live state', () => {
        feed(POINT, 400);
        const snap = sm.snapshot();
        snap.ema.Pointing_Up = -1;
        assert.notEqual(sm.snapshot().ema.Pointing_Up, -1);
    });

    test('thresholds are internally consistent', () => {
        const th = GESTURE_THRESHOLDS;
        assert.ok(th.GESTURE_HOLD < th.GESTURE_ACTIVATE);
        assert.ok(th.GESTURE_ACTIVATE < th.GESTURE_SWITCH);
        assert.ok(th.GESTURE_SWITCH < th.PALM_CLEAR);
        assert.ok(th.GESTURE_CONFIRM_SEC < th.GESTURE_RELEASE_SEC);
        assert.ok(Object.isFrozen(th));
    });
});

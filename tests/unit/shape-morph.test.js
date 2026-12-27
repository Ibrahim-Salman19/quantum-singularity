import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createShapeMorph, MORPH_MS, MORPH_HURRY_MS } from '../../src/core/shape-morph.js';

describe('shape morph', () => {
    test('REGRESSION: goes straight from the first shape to the last', () => {
        const m = createShapeMorph();
        m.go(5, 0);
        for (let t = 0; t <= MORPH_MS; t += 50) {
            m.tick(t);
            assert.ok([0, 5].includes(m.a) && [0, 5].includes(m.b), `at ${t} ms: ${m.a} and ${m.b}`);
            assert.ok([0, 5].includes(m.dominant));
        }
        assert.deepEqual([m.a, m.b, m.mix, m.active, m.value], [5, 5, 0, false, 5]);
    });

    test('eases: slow at both ends, monotonic between', () => {
        const m = createShapeMorph();
        m.go(1, 0);
        let last = 0;
        for (let t = 0; t < MORPH_MS; t += 20) { m.tick(t); assert.ok(m.mix >= last); last = m.mix; }
        m.set(0); m.go(1, 0); m.tick(MORPH_MS / 2);
        assert.ok(Math.abs(m.mix - 0.5) < 1e-9);
        m.set(0); m.go(1, 0); m.tick(MORPH_MS * 0.05);
        assert.ok(m.mix < 0.01);
    });

    test('changing your mind plays the morph backwards from where it is', () => {
        const m = createShapeMorph();
        m.go(3, 0); m.tick(MORPH_MS * 0.4);
        const mix = m.mix;
        m.go(0, 1000);
        assert.equal(m.target, 0);
        m.tick(1000);
        assert.ok(Math.abs(m.mix - mix) < 1e-9, 'no jump');
        m.tick(1000 + MORPH_MS);
        assert.deepEqual([m.a, m.mix, m.active], [0, 0, false]);
    });

    test('a third shape waits for a quick finish instead of making the field jump', () => {
        const m = createShapeMorph();
        m.go(2, 0); m.tick(MORPH_MS * 0.7);
        m.go(4, 1000);
        assert.equal(m.target, 4);
        assert.deepEqual([m.a, m.b], [0, 2]);
        m.tick(1000 + MORPH_HURRY_MS);
        assert.deepEqual([m.a, m.b, m.mix, m.active], [2, 4, 0, true]);
        m.tick(1000 + MORPH_HURRY_MS + MORPH_MS);
        assert.deepEqual([m.a, m.active], [4, false]);
        // Early in a morph the shape being left is nearer, so it finishes backwards.
        m.go(1, 0); m.tick(MORPH_MS * 0.2); m.go(4, 500); m.tick(500 + MORPH_MS);
        assert.deepEqual([m.a, m.active], [4, false]);
    });

    test('asking for the same shape twice changes nothing', () => {
        const m = createShapeMorph();
        m.go(0, 0);
        assert.equal(m.active, false);
        m.go(2, 0); m.tick(400);
        const mix = m.mix;
        m.go(2, 400); m.tick(400);
        assert.equal(m.mix, mix);
        m.tick(MORPH_MS);
        assert.equal(m.a, 2);
    });

    test('the slider holds any position between neighbours', () => {
        const m = createShapeMorph();
        m.set(2.3);
        assert.deepEqual([m.a, m.b, m.dominant, m.target], [2, 3, 2, 2]);
        assert.ok(Math.abs(m.mix - 0.3) < 1e-9 && Math.abs(m.value - 2.3) < 1e-9);
        m.set(5); assert.deepEqual([m.a, m.b, m.mix], [5, 5, 0]);
        m.set(99); assert.equal(m.a, 5);
        m.set('x'); assert.equal(m.a, 0);
        m.set(1.8); m.go(2, 0); m.tick(MORPH_MS);
        assert.equal(m.a, 2);
        m.tick(MORPH_MS * 2);
        assert.equal(m.a, 2);
    });

    test('zero duration snaps', () => {
        const m = createShapeMorph({ duration: 0 });
        m.go(3, 10); m.tick(10);
        assert.equal(m.a, 3);
    });
});

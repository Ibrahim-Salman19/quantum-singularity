import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createStage, OPENING_MS, REVEAL_MS, IDLE_MS, HELD_RECHECK_MS } from '../../src/core/stage.js';

const free = () => false;
const LIVE_AT = OPENING_MS + REVEAL_MS;

// Ticks at 20 Hz from `from` to `to` and returns the phase at the end.
function run(stage, from, to, isHeld = free) {
    let phase = stage.phase;
    for (let t = from; t <= to; t += 50) phase = stage.tick(t, isHeld);
    return phase;
}

describe('stage', () => {
    test('opens on the field, then brings the panels in, then steps back', () => {
        const stage = createStage();
        assert.equal(stage.phase, 'opening');
        assert.equal(run(stage, 0, OPENING_MS - 50), 'opening');
        assert.equal(run(stage, OPENING_MS, OPENING_MS), 'reveal');
        assert.equal(run(stage, OPENING_MS, LIVE_AT), 'live');
        assert.equal(run(stage, LIVE_AT, LIVE_AT + IDLE_MS - 50), 'live');
        assert.equal(run(stage, LIVE_AT + IDLE_MS, LIVE_AT + IDLE_MS), 'idle');
    });

    test('the clock starts with the first frame, however long loading took', () => {
        const stage = createStage();
        assert.equal(stage.tick(90000, free), 'opening');
        assert.equal(stage.tick(90000 + OPENING_MS - 1, free), 'opening');
        assert.equal(stage.tick(90000 + OPENING_MS, free), 'reveal');
    });

    test('a drifting mouse does not cut the opening short, a press does', () => {
        const stage = createStage();
        stage.tick(0, free);
        assert.equal(stage.input(500, false), 'opening');
        assert.equal(stage.input(600, true), 'live');
        assert.equal(run(stage, 650, 600 + IDLE_MS - 50), 'live');
    });

    test('any input brings the panels back and restarts the wait', () => {
        const stage = createStage({ opening: false });
        assert.equal(run(stage, 0, IDLE_MS), 'idle');
        assert.equal(run(stage, IDLE_MS, IDLE_MS + 60000), 'idle');
        const woken = IDLE_MS + 60000;
        assert.equal(stage.input(woken, false), 'live');
        assert.equal(run(stage, woken, woken + IDLE_MS - 50), 'live');
        assert.equal(run(stage, woken + IDLE_MS, woken + IDLE_MS), 'idle');
    });

    test('stays while something needs it, and asks at most once a second', () => {
        const stage = createStage({ opening: false });
        let asked = 0, held = true;
        const isHeld = () => { asked++; return held; };
        assert.equal(run(stage, 0, IDLE_MS + 10 * HELD_RECHECK_MS, isHeld), 'live');
        assert.ok(asked >= 10 && asked <= 11, `asked ${asked} times`);
        held = false;
        const later = IDLE_MS + 10 * HELD_RECHECK_MS;
        assert.equal(run(stage, later, later + HELD_RECHECK_MS, isHeld), 'idle');
    });

    test('with both retreats off it never leaves the live phase', () => {
        const stage = createStage({ opening: false, idle: false });
        assert.equal(run(stage, 0, IDLE_MS * 5), 'live');
        assert.equal(stage.input(IDLE_MS * 5), 'live');
    });
});

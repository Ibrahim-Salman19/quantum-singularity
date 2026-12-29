/**
 * When the interface is on stage, and when the field has it alone.
 *
 *   opening   the field is forming; only the title shows
 *   reveal    the panels fade in
 *   live      everything is there
 *   idle      nobody has touched anything for a while; the panels step back
 *
 * Pure: the caller passes the time in and shows the phase it gets back.
 *
 * @module core/stage
 */
export const OPENING_MS = 2200;
export const REVEAL_MS = 1200;
export const IDLE_MS = 7000;
export const HELD_RECHECK_MS = 1000;

/**
 * @param {{ opening?: boolean, idle?: boolean }} [options] which of the two retreats to
 *   use; both are off under prefers-reduced-motion
 */
export function createStage({ opening = true, idle = true } = {}) {
    let phase = opening ? 'opening' : 'live';
    let since = null;       // start of the current phase, or the last input while live

    function enter(next, now) { phase = next; since = now; }

    return {
        get phase() { return phase; },

        /**
         * The visitor did something. Drifting the mouse does not cut the opening short;
         * a press or a key does, because it is aimed at something.
         * @param {boolean} deliberate
         */
        input(now, deliberate = true) {
            if (phase === 'opening' || phase === 'reveal') {
                if (deliberate) enter('live', now);
            } else {
                enter('live', now);
            }
            return phase;
        },

        /**
         * @param {number} now ms
         * @param {() => boolean} isHeld whether something needs the panels to stay; asked
         *   only when they are about to leave, and again a second later if they may not
         */
        tick(now, isHeld) {
            if (since === null) since = now;
            const age = now - since;
            if (phase === 'opening' && age >= OPENING_MS) enter('reveal', now);
            else if (phase === 'reveal' && age >= REVEAL_MS) enter('live', now);
            else if (phase === 'live' && idle && age >= IDLE_MS) {
                if (isHeld()) since = now - IDLE_MS + HELD_RECHECK_MS;
                else enter('idle', now);
            }
            return phase;
        }
    };
}

/**
 * Gesture classification: which fingers are straight, read from MediaPipe's 21 hand
 * landmarks, which gesture that makes, and a second opinion from MediaPipe's own
 * trained classifier.
 *
 * Everything here is pure maths over plain `{x, y, z}` objects -- no DOM, no
 * Three.js, no MediaPipe import -- so it runs unchanged in the browser and under
 * `node --test`.
 *
 * Landmark indices follow MediaPipe's hand model:
 *   0 wrist · 1-4 thumb · 5-8 index · 9-12 middle · 13-16 ring · 17-20 pinky
 *
 * @module gesture/classifier
 */
import { clamp, clamp01, smooth01 } from '../core/math.js';

/** The three gestures the experience responds to. */
export const GESTURE_NAMES = Object.freeze(['Pointing_Up', 'Open_Palm', 'Victory']);

export const GESTURE_LABELS = Object.freeze({
    Pointing_Up: 'POINT',
    Open_Palm: 'OPEN PALM',
    Victory: 'V SIGN'
});

const FINGER_JOINTS = Object.freeze({
    index:  [5, 6, 7, 8],
    middle: [9, 10, 11, 12],
    ring:   [13, 14, 15, 16],
    pinky:  [17, 18, 19, 20]
});

// Neutral score used when a joint is missing or degenerate. 0.5 == "no evidence
// either way", which keeps an unreadable finger from dominating a gesture score.
const UNKNOWN = 0.5;
const DEG = 180 / Math.PI;

function dist3(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Angle in degrees between a->b and c->d, or NaN when either has no length. */
function angleBetween(a, b, c, d) {
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
    const vx = d.x - c.x, vy = d.y - c.y, vz = d.z - c.z;
    const lu = Math.sqrt(ux * ux + uy * uy + uz * uz);
    const lv = Math.sqrt(vx * vx + vy * vy + vz * vz);
    if (lu < 1e-6 || lv < 1e-6) return NaN;
    const cos = (ux * vx + uy * vy + uz * vz) / (lu * lv);
    return Math.acos(cos < -1 ? -1 : cos > 1 ? 1 : cos) * DEG;
}

/** How far a->b leans from straight up on screen, in degrees. Image y grows downwards. */
function leanFromUp(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const l = Math.sqrt(dx * dx + dy * dy);
    return l < 1e-6 ? NaN : Math.acos(clamp(-dy / l, -1, 1)) * DEG;
}

/**
 * How straight a finger is, 0 (folded) to 1 (straight), from three signs that fail in
 * different ways: the bend at the middle joint, how much further than that joint the
 * tip reaches from the wrist, and whether the finger still runs the way the palm does.
 *
 * The limits come from the photographs described in VALIDATION.md. Each sits in the gap
 * between folded and straight fingers there; the pinky never opens quite as far.
 */
function fingerStraightness(lm, [mcp, pip, dip, tip], isPinky) {
    const wrist = lm[0];
    if (!wrist || !lm[mcp] || !lm[pip] || !lm[dip] || !lm[tip]) return UNKNOWN;
    const slack = isPinky ? 6 : 0;
    let sum = 0, readable = 0;

    const bend = angleBetween(lm[mcp], lm[pip], lm[pip], lm[dip]);
    if (!Number.isNaN(bend)) { sum += 1 - smooth01(14 + slack, 42 + slack, bend); readable++; }

    const toJoint = dist3(wrist, lm[pip]);
    if (toJoint > 1e-6) {
        sum += smooth01(0.98, isPinky ? 1.19 : 1.22, dist3(wrist, lm[tip]) / toJoint);
        readable++;
    }

    const turn = angleBetween(wrist, lm[mcp], lm[pip], lm[tip]);
    if (!Number.isNaN(turn)) { sum += 1 - smooth01(50, 105, turn); readable++; }

    return readable ? sum / readable : UNKNOWN;
}

/**
 * Whether the thumb stands out: how far its tip is from the ring finger, which it holds
 * down in a V, in hand lengths. Measured as seen, because the model's depth folds in a
 * thumb that is plainly out.
 */
function thumbOut(lm) {
    const size = handSize(lm);
    if (!lm[4] || !lm[14] || size < 1e-6) return UNKNOWN;
    return smooth01(0.58, 0.78, Math.hypot(lm[4].x - lm[14].x, lm[4].y - lm[14].y) / size);
}

/**
 * How sure it is that a fourth raised finger was invented, 0 to 1. Three fingers up with
 * the thumb folded over the small one is often drawn as four, and the invented finger
 * then lies on its neighbour. Four that are really up stand apart when the thumb is
 * folded, and in a palm with the fingers together the thumb is not across it.
 */
function inventedFinger(lm) {
    const size = handSize(lm);
    if (!lm[4] || !lm[12] || !lm[16] || !lm[17] || !lm[20] || size < 1e-6) return 0;
    const gap = (a, b) => Math.hypot(lm[a].x - lm[b].x, lm[a].y - lm[b].y) / size;
    const folded = 1 - smooth01(0.38, 0.52, gap(4, 17));
    const apart = Math.min(smooth01(0.28, 0.38, gap(16, 20)), smooth01(0.13, 0.21, gap(12, 16)));
    return folded * (1 - apart);
}

/** |z| of the palm's unit normal: 1 faces the camera (either side), 0 is edge-on. */
function palmFacing(lm) {
    if (!lm[0] || !lm[5] || !lm[17]) return NaN;
    const ax = lm[5].x - lm[0].x, ay = lm[5].y - lm[0].y, az = lm[5].z - lm[0].z;
    const bx = lm[17].x - lm[0].x, by = lm[17].y - lm[0].y, bz = lm[17].z - lm[0].z;
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    return l < 1e-12 ? NaN : Math.abs(nz) / l;
}

// Every finger has to be right, so the worst one carries most of the weight. A plain
// average lets three correct fingers hide a wrong one, which is how three raised
// fingers used to come close to an open palm.
function allOf(a, b, c, d) {
    return 0.6 * Math.min(a, b, c, d) + 0.4 * (a + b + c + d) / 4;
}

const known = (v, fallback) => (Number.isNaN(v) ? fallback : v);

/**
 * Score each supported gesture from the hand's shape alone.
 *
 * Fingers are read from the image landmarks. The metric world landmarks look like the
 * better source, being free of perspective, but on real photographs their depth is a
 * guess that bends straight fingers: the index of a pointing hand overlaps a folded one
 * there and is cleanly apart in the image. World landmarks are used where depth is the
 * question: which way the palm faces.
 *
 * Both sets have y growing downwards.
 *
 * @param {Array<{x:number,y:number,z:number}>} normalized image landmarks in [0,1]
 * @param {Array<{x:number,y:number,z:number}>} [world] metric world landmarks
 * @param {number} [aspect] width / height of the camera frame. Landmarks are divided by
 *        width and height separately, so angles are only right once this is undone.
 * @returns {{Pointing_Up:number, Open_Palm:number, Victory:number, handScale:number, raised:number}}
 *          gesture scores in [0,1]; apparent hand size in frame heights; and how
 *          upright the hand is held, 0 for one hanging at rest
 */
export function geometryGestureScores(normalized, world, aspect = 1) {
    if (!(normalized?.length >= 21) || !normalized[0] || !normalized[9]) {
        return { Pointing_Up: 0, Open_Palm: 0, Victory: 0, handScale: 0, raised: 0 };
    }
    const k = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    const lm = normalized.map((p) => p && { x: p.x * k, y: p.y, z: (p.z || 0) * k });
    const metric = world?.length >= 21 ? world : lm;

    const index  = fingerStraightness(lm, FINGER_JOINTS.index);
    const middle = fingerStraightness(lm, FINGER_JOINTS.middle);
    const ring   = fingerStraightness(lm, FINGER_JOINTS.ring);
    const pinky  = fingerStraightness(lm, FINGER_JOINTS.pinky, true);

    // A hand is only a command while it is held up. Resting hands are usually half open
    // and would otherwise read as a palm; they hang, and raised ones do not.
    const raised = 1 - smooth01(55, 90, known(leanFromUp(lm[0], lm[9]), 180));
    // Pointing sideways is how you reach the sides, so only downwards is refused.
    const aim = lm[5] && lm[8] ? 1 - smooth01(95, 125, known(leanFromUp(lm[5], lm[8]), 180)) : 0;
    // The hand around a phone or against a cheek has its fingers straight too, but across.
    const fingersUp = lm[12] ? 1 - smooth01(45, 70, known(leanFromUp(lm[9], lm[12]), 0)) : UNKNOWN;
    const facing = smooth01(0.20, 0.50, known(palmFacing(metric), 0.35));

    return {
        Pointing_Up: clamp01(allOf(index, 1 - middle, 1 - ring, 1 - pinky) * aim),
        Open_Palm:   clamp01(allOf(index, middle, ring, pinky) * raised * fingersUp * facing
                             * (1 - inventedFinger(lm))),
        // A V with the thumb well out is a count of three.
        Victory:     clamp01(allOf(index, middle, 1 - ring, 1 - pinky) * raised * (1 - 0.8 * thumbOut(lm))),
        handScale: handSize(lm),
        raised
    };
}

// Palm width over palm length on a hand seen flat.
const PALM_PROPORTION = 0.72;

/**
 * Apparent size of the hand on screen. Turning the hand shortens the palm one way and
 * tipping it shortens the other, so the larger of the two measures hardly moves with
 * either, and only distance changes it.
 */
function handSize(lm) {
    const flat = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const length = flat(lm[0], lm[9]);
    const width = lm[5] && lm[17] ? flat(lm[5], lm[17]) / PALM_PROPORTION : 0;
    const size = Math.max(length, width);
    return Number.isFinite(size) ? size : 0;
}

// Reused across calls: this runs for every camera reading.
const mlScores = { Pointing_Up: 0, Open_Palm: 0, Victory: 0 };

/**
 * Pick our three gestures out of MediaPipe's categories. Its others (a fist, a thumb up,
 * None) are dropped: see fuseGestureScores() for why they are not counted against.
 * NOTE: returns a shared scratch object that is overwritten on the next call.
 *
 * @param {Array<{categoryName:string, score:number}>} categories
 */
export function mediaPipeGestureScores(categories) {
    mlScores.Pointing_Up = 0;
    mlScores.Open_Palm = 0;
    mlScores.Victory = 0;
    for (const c of categories || []) {
        const name = c?.categoryName;
        // Object.hasOwn, not `in`: `in` also matches Object.prototype keys, so a
        // category literally named "constructor" would corrupt the map.
        if (name && Object.hasOwn(mlScores, name)) {
            mlScores[name] = Math.max(mlScores[name], clamp01(c.score));
        }
    }
    return mlScores;
}

// Reused across calls so the fusion stage performs no per-frame allocation.
const fused = { Pointing_Up: 0, Open_Palm: 0, Victory: 0 };

// What the trained classifier may add. It is confident on textbook poses facing the
// camera and answers None for most others that people make (the back of the hand, a palm
// with the fingers together), so it can lift a gesture the shape half supports but its
// None is not evidence against one.
const RESCUE_CONFIDENCE = 0.70;
const RESCUE_SHAPE = 0.30;
const RESCUED_SCORE = 0.80;

/**
 * Combine the hand's shape with the trained classifier.
 *
 * The shape decides. On photographs of real hands, giving the trained classifier the
 * majority vote recognised 70 % of the gestures and this recognises almost 99 % (VALIDATION.md).
 * NOTE: returns a shared scratch object that is overwritten on the next call.
 */
export function fuseGestureScores(geom, ml) {
    for (const name of GESTURE_NAMES) {
        const shape = clamp01(geom?.[name]);
        const rescued = clamp01(ml?.[name]) > RESCUE_CONFIDENCE && shape > RESCUE_SHAPE;
        fused[name] = rescued ? Math.max(shape, RESCUED_SCORE) : shape;
    }
    return fused;
}

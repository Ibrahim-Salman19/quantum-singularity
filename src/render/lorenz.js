/**
 * Precomputed Lorenz orbits.
 *
 * The attractor has no closed form, and integrating it per particle per frame in a
 * vertex shader is out of the question. It does not have to be: the flow does not
 * depend on time, so a set of orbits can be integrated once, stored in a texture,
 * and particles then ride along them. What is drawn is the real system, not a
 * surface shaped to resemble it.
 *
 * @module render/lorenz
 */

export const LORENZ = Object.freeze({ sigma: 10, rho: 28, beta: 8 / 3 });

/** Samples per orbit (texture width) and number of orbits (texture height). */
export const LORENZ_SAMPLES = 2048;
export const LORENZ_ORBITS = 32;
export const LORENZ_DT = 0.006;

/** Time derivative of the Lorenz system at [x, y, z]. */
export function lorenzDerivative([x, y, z], { sigma, rho, beta } = LORENZ) {
    return [sigma * (y - x), x * (rho - z) - y, x * y - beta * z];
}

/** One fourth-order Runge-Kutta step. */
export function lorenzStep(p, dt) {
    const at = (k, h) => [p[0] + k[0] * h, p[1] + k[1] * h, p[2] + k[2] * h];
    const k1 = lorenzDerivative(p);
    const k2 = lorenzDerivative(at(k1, dt / 2));
    const k3 = lorenzDerivative(at(k2, dt / 2));
    const k4 = lorenzDerivative(at(k3, dt));
    return [0, 1, 2].map(i => p[i] + dt / 6 * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]));
}

/**
 * Integrate every orbit into RGBA texels: xyz is the position, centred and scaled to
 * roughly the unit ball with the attractor's z axis pointing up, and w is the speed
 * relative to the fastest typical passage (0..1).
 *
 * @returns {Float32Array} samples * orbits * 4 values, one orbit per row
 */
export function buildLorenzOrbits({ samples = LORENZ_SAMPLES, orbits = LORENZ_ORBITS, dt = LORENZ_DT } = {}) {
    const out = new Float32Array(samples * orbits * 4);
    // One continuous trajectory cut into rows. It is started off the attractor and run
    // in first, so the approach to it is never drawn.
    let p = [0.1, 0, 25];
    for (let i = 0; i < 4000; i++) p = lorenzStep(p, dt);
    for (let i = 0; i < samples * orbits; i++) {
        const v = lorenzDerivative(p);
        out[i * 4] = p[0] / 25;
        out[i * 4 + 1] = (p[2] - 25) / 25;
        out[i * 4 + 2] = p[1] / 25;
        out[i * 4 + 3] = Math.min(1, Math.hypot(v[0], v[1], v[2]) / 260);
        p = lorenzStep(p, dt);
    }
    return out;
}

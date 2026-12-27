import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { LORENZ, buildLorenzOrbits, lorenzDerivative, lorenzStep } from '../../src/render/lorenz.js';

describe('Lorenz orbits', () => {
    test('the two lobe centres are fixed points of the flow', () => {
        const { rho, beta } = LORENZ;
        const c = Math.sqrt(beta * (rho - 1));
        for (const p of [[0, 0, 0], [c, c, rho - 1], [-c, -c, rho - 1]]) {
            for (const v of lorenzDerivative(p)) assert.ok(Math.abs(v) < 1e-9);
        }
    });

    test('the integrator is fourth order: halving the step cuts the error about 16 times', () => {
        const run = (steps) => {
            let p = [1, 1, 20];
            for (let i = 0; i < steps; i++) p = lorenzStep(p, 0.32 / steps);
            return p;
        };
        const exact = run(4096);
        const error = (steps) => Math.hypot(...run(steps).map((v, i) => v - exact[i]));
        const ratio = error(16) / error(32);
        assert.ok(ratio > 11 && ratio < 24, `ratio ${ratio}`);
    });

    const samples = 2048, orbits = 8;
    const data = buildLorenzOrbits({ samples, orbits });
    const at = (i) => data.subarray(i * 4, i * 4 + 4);

    test('fills every texel with a finite point near the unit ball and a 0..1 speed', () => {
        assert.equal(data.length, samples * orbits * 4);
        for (let i = 0; i < samples * orbits; i++) {
            const [x, y, z, speed] = at(i);
            assert.ok(Math.hypot(x, y, z) < 1.6, `texel ${i}`);
            assert.ok(speed >= 0 && speed <= 1);
        }
    });

    test('visits both wings about equally', () => {
        let right = 0;
        for (let i = 0; i < samples * orbits; i++) if (at(i)[0] > 0) right++;
        const share = right / (samples * orbits);
        assert.ok(share > 0.3 && share < 0.7, `share ${share}`);
    });

    test('neighbouring samples are close, so particles glide and never jump along an orbit', () => {
        for (let i = 1; i < samples * orbits; i++) {
            const a = at(i - 1), b = at(i);
            assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 0.09, `texel ${i}`);
        }
    });
});

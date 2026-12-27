import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PALETTES, RAMP_STOPS, hexToLinear, mixRamps, paletteRamp, srgbToLinear } from '../../src/render/palettes.js';
import { PARTICLE_VERTEX_SHADER } from '../../src/render/shaders/particles.js';
import { NEBULA_FRAGMENT_SHADER } from '../../src/render/shaders/nebula.js';

const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

describe('palettes', () => {
    test('there is one for every swatch, each with the stop count the shaders declare', () => {
        assert.equal(PALETTES.length, 5);
        for (const { name, stops } of PALETTES) {
            assert.equal(stops.length, RAMP_STOPS, name);
            for (const hex of stops) assert.match(hex, /^#[0-9a-f]{6}$/, name);
        }
        for (const shader of [PARTICLE_VERTEX_SHADER, NEBULA_FRAGMENT_SHADER]) {
            assert.equal(shader.match(/uniform vec3\s+uRamp\[(\d+)\];/)?.[1], String(RAMP_STOPS));
        }
    });

    test('hot particles are always brighter than cold ones', () => {
        for (const { name, stops } of PALETTES) {
            const [cold, , mid, , hot] = stops.map(hexToLinear).map(luminance);
            assert.ok(hot > mid * 0.9 && hot > cold * 4, `${name}: ${cold.toFixed(3)} ${mid.toFixed(3)} ${hot.toFixed(3)}`);
        }
    });

    test('the cold end is a colour, not grey', () => {
        // The coldest stop also tints the backdrop, so a grey one would dull the whole frame.
        for (const { name, stops } of PALETTES) {
            const c = hexToLinear(stops[0]);
            assert.ok(Math.max(...c) > 3 * Math.min(...c), name);
        }
    });

    test('stops are converted to linear light', () => {
        assert.equal(srgbToLinear(0), 0);
        assert.equal(srgbToLinear(1), 1);
        assert.ok(Math.abs(srgbToLinear(0.5) - 0.21404) < 1e-4);
        assert.ok(Math.abs(srgbToLinear(0.02) - 0.02 / 12.92) < 1e-9);
        assert.deepEqual(hexToLinear('#ff0000'), [1, 0, 0]);
    });

    test('a ramp is the flat array the uniform takes, and an unknown index is the default', () => {
        assert.equal(paletteRamp(2).length, RAMP_STOPS * 3);
        assert.deepEqual(paletteRamp(99), paletteRamp(0));
        assert.deepEqual([...paletteRamp(1).slice(0, 3)].map(Math.fround), hexToLinear(PALETTES[1].stops[0]).map(Math.fround));
    });

    test('mixing starts at one ramp, ends at the other and never overshoots', () => {
        const a = paletteRamp(0), b = paletteRamp(3), out = new Float32Array(a.length);
        assert.equal(mixRamps(a, b, 0, out), out);
        assert.deepEqual(out, a);
        mixRamps(a, b, 7, out);
        for (let i = 0; i < out.length; i++) assert.ok(Math.abs(out[i] - b[i]) < 1e-6);
        mixRamps(a, b, 0.5, out);
        assert.ok(Math.abs(out[4] - (a[4] + b[4]) / 2) < 1e-6);
    });
});

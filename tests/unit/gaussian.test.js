import test from 'node:test';
import assert from 'node:assert/strict';
import { gaussianTaps } from '../../src/core/gaussian.js';

// What the blur is defined as: one read per texel.
function blurPlain(signal, at, radius) {
    const sigma = radius / 3;
    let sum = 0;
    for (let i = -(radius - 1); i <= radius - 1; i++) sum += signal[at + i] * 0.39894 * Math.exp(-0.5 * i * i / (sigma * sigma)) / sigma;
    return sum;
}
// What a GPU returns between two texels.
const bilinear = (signal, x) => { const i = Math.floor(x), f = x - i; return signal[i] * (1 - f) + signal[i + 1] * f; };

test('two texels per read give the same blur as one', () => {
    const signal = Array.from({ length: 80 }, (_, i) => Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1);
    for (const radius of [6, 7, 10, 14, 18, 22]) {
        const { centre, offsets, weights } = gaussianTaps(radius);
        const sum = offsets.reduce((s, o, k) => s + weights[k] * (bilinear(signal, 40 + o) + bilinear(signal, 40 - o)), signal[40] * centre);
        assert.ok(Math.abs(sum - blurPlain(signal, 40, radius)) < 1e-12, `radius ${radius}`);
    }
});

test('it takes about half the reads', () => {
    assert.equal(gaussianTaps(6).offsets.length, 3);
    assert.equal(gaussianTaps(22).offsets.length, 11);
});

test('the weights add up to one, so a flat area keeps its brightness', () => {
    for (const radius of [6, 10, 14, 18, 22]) {
        const { centre, weights } = gaussianTaps(radius);
        const total = centre + 2 * weights.reduce((s, w) => s + w, 0);
        assert.ok(Math.abs(total - 1) < 0.01, `radius ${radius}: ${total}`);
    }
});

test('every read stays inside the kernel', () => {
    for (const radius of [6, 7, 22]) {
        for (const offset of gaussianTaps(radius).offsets) assert.ok(offset >= 1 && offset <= radius - 1);
    }
});

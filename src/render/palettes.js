/**
 * Colour palettes for the particle field.
 *
 * Each palette is a five-stop ramp from the coldest particle to the hottest one.
 * The shader looks a particle's "heat" (0..1, supplied by its shape) up in the
 * ramp, so one number per particle carries the whole colour design and a palette
 * is plain data that can be tested without a GPU.
 *
 * Stops are authored in sRGB, as a designer picks them, and converted to linear
 * light once: particles blend additively, and light only adds up correctly there.
 *
 * @module render/palettes
 */

/** Number of colour stops in every ramp. Mirrors `uRamp[5]` in the shaders. */
export const RAMP_STOPS = 5;

export const PALETTES = Object.freeze([
    { name: 'Deep Space Teal', stops: ['#14245e', '#1663b8', '#12c4b4', '#a5ecc4', '#ffc987'] },
    { name: 'Solar Supernova', stops: ['#3d0f3f', '#a81d43', '#f0582a', '#ffb347', '#fff0c9'] },
    { name: 'Ion Violet',      stops: ['#1f1460', '#6a2fd0', '#c94fe0', '#6fd0ff', '#e9f4ff'] },
    { name: 'Aurora',          stops: ['#0b2f5a', '#0f8f86', '#3fe08a', '#c6f36a', '#ffb3dd'] },
    { name: 'Spectrum',        stops: ['#3b36e0', '#a838dd', '#f2477a', '#ffa53a', '#62ecc8'] }
].map(p => Object.freeze({ ...p, stops: Object.freeze(p.stops) })));

/** sRGB transfer function, one channel, 0..1 to linear light. */
export function srgbToLinear(c) {
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** `#rrggbb` to a linear-light [r, g, b]. */
export function hexToLinear(hex) {
    const n = Number.parseInt(hex.slice(1), 16);
    return [n >> 16 & 255, n >> 8 & 255, n & 255].map(v => srgbToLinear(v / 255));
}

/** A palette as the flat linear array the `uRamp` uniform takes. */
export function paletteRamp(index) {
    const palette = PALETTES[index] ?? PALETTES[0];
    return Float32Array.from(palette.stops.flatMap(hexToLinear));
}

/**
 * Cross-fade between two ramps, into `out` so the render loop allocates nothing.
 */
export function mixRamps(from, to, amount, out) {
    const k = Math.min(1, Math.max(0, amount));
    for (let i = 0; i < out.length; i++) out[i] = from[i] + (to[i] - from[i]) * k;
    return out;
}

/**
 * Gaussian blur weights, two texels per texture read.
 *
 * A bilinear fetch placed between two texels returns their weighted average, so one read
 * does the work of two and the result is the same.
 *
 * @module core/gaussian
 */

/**
 * One side of a symmetric Gaussian of standard deviation radius / 3.
 *
 * @param {number} radius  Texels the kernel covers on each side, the centre included.
 * @returns {{centre: number, offsets: number[], weights: number[]}}  Weight of the centre
 *   texel, then a distance in texels and a weight for each read to either side of it.
 */
export function gaussianTaps(radius) {
    const sigma = radius / 3;
    const weight = (i) => i < radius ? 0.39894 * Math.exp(-0.5 * i * i / (sigma * sigma)) / sigma : 0;
    const offsets = [], weights = [];
    for (let i = 1; i < radius; i += 2) {
        const a = weight(i), b = weight(i + 1);
        offsets.push(i + b / (a + b));
        weights.push(a + b);
    }
    return { centre: weight(0), offsets, weights };
}

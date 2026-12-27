/**
 * The glow around bright particles: a bright pass, then five Gaussian blurs, each at half
 * the resolution of the one before, added up into one texture.
 *
 * It draws what Three.js's UnrealBloomPass draws with the same mix, and costs less:
 *   - each blur reads two texels at a time;
 *   - nothing is blended back over the frame. The final pass adds `texture` itself, which
 *     saves a full-screen blend and, on phones, loading the frame into tile memory again;
 *   - targets have no depth buffer, and are 8-bit where the device cannot render to floats;
 *   - it is sized in CSS pixels. The blurs are a fixed number of texels wide, so in device
 *     pixels the glow would be half as wide on a 2x screen at four times the cost, change
 *     whenever the governor lowers the resolution, and differ in a saved image.
 *
 * Three.js is loaded at run time, so it is passed in rather than imported.
 *
 * @module render/bloom
 */
import { gaussianTaps } from '../core/gaussian.js';
import { FULLSCREEN_VERTEX_SHADER } from './shaders/nebula.js';
import {
    BRIGHT_PASS_FRAGMENT_SHADER, HALVE_FRAGMENT_SHADER, BLUR_FRAGMENT_SHADER, GLOW_FRAGMENT_SHADER
} from './shaders/bloom.js';

// Tight glow, little haze: more weight on the wide blurs lays a grey veil over the black
// parts of an HDR frame.
const MIX = [3.0, 1.38, 0.54, 0.126, 0.030];
const RADII = [6, 10, 14, 18, 22];

/**
 * @param {object} THREE
 * @param {{Pass: Function, FullScreenQuad: Function}} passes  From three/addons Pass.js.
 * @param {{hdr: boolean, threshold: number, strength: number, pixelRatio: () => number}} options
 */
export function createBloomPass(THREE, { Pass, FullScreenQuad }, { hdr, threshold, strength, pixelRatio }) {
    const target = () => new THREE.WebGLRenderTarget(1, 1, {
        type: hdr ? THREE.HalfFloatType : THREE.UnsignedByteType, depthBuffer: false, stencilBuffer: false
    });
    const material = (name, fragmentShader, uniforms, defines = {}) => new THREE.ShaderMaterial({
        name, glslVersion: THREE.GLSL3, vertexShader: FULLSCREEN_VERTEX_SHADER, fragmentShader, uniforms, defines,
        blending: THREE.NoBlending, depthTest: false, depthWrite: false
    });

    const levels = RADII.map((radius) => {
        const { centre, offsets, weights } = gaussianTaps(radius);
        return {
            result: target(),       // the smaller picture, and in the end its blur
            scratch: target(),      // blurred in one direction
            blur: material('BloomBlur', BLUR_FRAGMENT_SHADER, {
                uSource: { value: null }, uStep: { value: new THREE.Vector2() },
                uCentre: { value: centre }, uOffsets: { value: offsets }, uWeights: { value: weights }
            }, { TAPS: offsets.length })
        };
    });
    const bright = material('BloomBright', BRIGHT_PASS_FRAGMENT_SHADER, { uSource: { value: null }, uThreshold: { value: threshold } });
    const halve = material('BloomHalve', HALVE_FRAGMENT_SHADER, { uSource: { value: null } });
    const glow = material('BloomGlow', GLOW_FRAGMENT_SHADER, {
        ...Object.fromEntries(levels.map(({ result }, i) => [`uBlur${i}`, { value: result.texture }])),
        uMix: { value: [...MIX] }
    });
    // The first blur's scratch target is free again by the time the sum is written.
    const output = levels[0].scratch;
    const quad = new FullScreenQuad(bright);
    const draw = (renderer, mat, to) => {
        quad.material = mat;
        renderer.setRenderTarget(to);
        quad.render(renderer);
    };

    class BloomPass extends Pass {
        constructor() {
            super();
            this.needsSwap = false;     // the frame itself is left alone
            this.strength = strength;
            this.texture = output.texture;
        }
        setSize(width, height) {
            const ratio = Math.max(1, pixelRatio());
            let w = Math.round(width / ratio / 2), h = Math.round(height / ratio / 2);
            for (const { result, scratch } of levels) {
                w = Math.max(1, w); h = Math.max(1, h);
                result.setSize(w, h); scratch.setSize(w, h);
                w = Math.round(w / 2); h = Math.round(h / 2);
            }
        }
        render(renderer, writeBuffer, readBuffer) {
            let source = readBuffer.texture;
            levels.forEach(({ result, scratch, blur }, i) => {
                const shrink = i === 0 ? bright : halve;
                shrink.uniforms.uSource.value = source;
                draw(renderer, shrink, result);
                blur.uniforms.uSource.value = result.texture;
                blur.uniforms.uStep.value.set(1 / result.width, 0);
                draw(renderer, blur, scratch);
                blur.uniforms.uSource.value = scratch.texture;
                blur.uniforms.uStep.value.set(0, 1 / result.height);
                draw(renderer, blur, result);
                source = result.texture;
            });
            MIX.forEach((share, i) => { glow.uniforms.uMix.value[i] = share * this.strength; });
            draw(renderer, glow, output);
        }
        dispose() {
            for (const { result, scratch, blur } of levels) { result.dispose(); scratch.dispose(); blur.dispose(); }
            bright.dispose(); halve.dispose(); glow.dispose();
        }
    }
    return new BloomPass();
}

/**
 * Shaders of the glow (GLSL ES 3.00). See render/bloom.js for how they are chained.
 *
 * @module render/shaders/bloom
 */

/**
 * What gets blurred. Passing the HDR value straight on would let the one brightest rim in
 * the frame decide how much glow lands on everything around it, the black hole's shadow
 * included. This levels off: past a few times display white, a brighter source stops
 * adding glow.
 */
export const BRIGHT_PASS_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    uniform sampler2D uSource;
    uniform float uThreshold;
    in vec2 vUv;
    out vec4 fragColor;
    // An infinite value would spread over the screen.
    vec3 source(vec2 offset) { return min(texture(uSource, vUv + offset).rgb, 4096.0); }
    void main() {
        // On a dense screen this target is up to four times smaller than the frame each
        // way. Four taps cover every pixel in between, so sparks do not flicker in and
        // out of the glow; at 1x one is enough.
        vec2 o = max(0.5 * vec2(dFdx(vUv.x), dFdy(vUv.y)) - 1.0 / vec2(textureSize(uSource, 0)), 0.0);
        vec3 c = o.x < 1e-6 ? source(vec2(0.0))
            : 0.25 * (source(o) + source(-o) + source(vec2(o.x, -o.y)) + source(vec2(-o.x, o.y)));
        float peak = max(c.r, max(c.g, c.b));
        float over = max(peak - uThreshold, 0.0);
        fragColor = vec4(c / max(peak, 1e-4) * over / (1.0 + over * 0.30), 1.0);
    }
`;

/** Halves the resolution: one read between four texels averages them. */
export const HALVE_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    uniform sampler2D uSource;
    in vec2 vUv;
    out vec4 fragColor;
    void main() { fragColor = vec4(texture(uSource, vUv).rgb, 1.0); }
`;

/** One direction of a Gaussian; TAPS reads to each side, from core/gaussian.js. */
export const BLUR_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    uniform sampler2D uSource;
    uniform vec2 uStep;              // one texel along the blur
    uniform float uCentre, uOffsets[TAPS], uWeights[TAPS];
    in vec2 vUv;
    out vec4 fragColor;
    void main() {
        vec3 sum = texture(uSource, vUv).rgb * uCentre;
        for (int i = 0; i < TAPS; i++) {
            vec2 o = uStep * uOffsets[i];
            sum += (texture(uSource, vUv + o).rgb + texture(uSource, vUv - o).rgb) * uWeights[i];
        }
        fragColor = vec4(sum, 1.0);
    }
`;

/** Adds the five blurs up. */
export const GLOW_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    uniform sampler2D uBlur0, uBlur1, uBlur2, uBlur3, uBlur4;
    uniform float uMix[5];
    in vec2 vUv;
    out vec4 fragColor;
    void main() {
        fragColor = vec4(
            uMix[0] * texture(uBlur0, vUv).rgb + uMix[1] * texture(uBlur1, vUv).rgb +
            uMix[2] * texture(uBlur2, vUv).rgb + uMix[3] * texture(uBlur3, vUv).rgb +
            uMix[4] * texture(uBlur4, vUv).rgb, 1.0);
    }
`;

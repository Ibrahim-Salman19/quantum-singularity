/**
 * Final pass (GLSL ES 3.00): the HDR frame becomes the picture on screen. Radial
 * chromatic aberration, vignette, tone mapping, film grain and dithering, then the sRGB
 * encode. It replaces Three.js's OutputPass, so the chain is one full-screen pass
 * shorter.
 *
 * @module render/shaders/cinematic
 */

/**
 * What the bloom pass blurs. Its stock filter passes the HDR value straight on, so the
 * one brightest rim in the frame decides how much glow lands on everything around it,
 * the black hole's shadow included. This one levels off: past a few times display white,
 * a brighter source stops adding glow. Same uniforms as the filter it replaces.
 */
export const BRIGHT_PASS_FRAGMENT_SHADER = /* glsl */`
        uniform sampler2D tDiffuse;
        uniform float luminosityThreshold;
        varying vec2 vUv;
        // An infinite value would spread over the screen.
        vec3 source(vec2 offset) { return min(texture2D(tDiffuse, vUv + offset).rgb, 4096.0); }
        void main() {
            // On a dense screen this target is up to four times smaller than the frame each
            // way. Four taps cover every pixel in between, so sparks do not flicker in and
            // out of the glow; at 1x one is enough.
            vec2 o = max(0.5 * vec2(dFdx(vUv.x), dFdy(vUv.y)) - 1.0 / vec2(textureSize(tDiffuse, 0)), 0.0);
            vec3 c = o.x < 1e-6 ? source(vec2(0.0))
                : 0.25 * (source(o) + source(-o) + source(vec2(o.x, -o.y)) + source(vec2(-o.x, o.y)));
            float peak = max(c.r, max(c.g, c.b));
            float over = max(peak - luminosityThreshold, 0.0);
            gl_FragColor = vec4(c / max(peak, 1e-4) * over / (1.0 + over * 0.30), 1.0);
        }
`;

export const CINEMATIC_VERTEX_SHADER = /* glsl */`
        out vec2 vUv;
        void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }
`;

export const CINEMATIC_FRAGMENT_SHADER = /* glsl */`
        precision highp float;
        precision highp int;
        // GLSL ES 3.0 output variable (gl_FragColor is removed in GLSL3).
        out vec4 fragColor;
        uniform sampler2D tDiffuse;
        uniform float uTime, uCA, uVig, uGrain, uExposure;
        uniform vec2 uAspect;
        in vec2 vUv;

        // Tone mapping for additive light. The usual film curves run on each channel, which
        // pulls every dense region to white: the brighter the particles pile up, the less
        // colour they keep. Here the curve runs on the brightest channel and the other two
        // follow it, so density reads as brightness and hue survives. A quarter of the
        // per-channel result is mixed back in, which lets the very hottest areas bleach.
        vec3 toneMap(vec3 c) {
            float peak = max(c.r, max(c.g, c.b));
            float shoulder = peak * (1.0 + peak / 144.0) / (1.0 + peak);
            vec3 film = c * (1.0 + c / 144.0) / (1.0 + c);
            return min(mix(c * (shoulder / max(peak, 1e-5)), film, 0.25), 1.0);
        }

        vec3 encode(vec3 c) {
            return mix(c * 12.92, 1.055 * pow(max(c, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
        }

        void main() {
            // Work in an aspect-corrected space so "distance from centre" is a real
            // radial distance rather than a UV-space ellipse.
            vec2 c = (vUv - 0.5) * uAspect;
            float d = length(c);

            vec3 col;
            // Chromatic aberration costs three texture fetches. When the effect is dialled
            // down (reduced motion, low quality) it is invisible, so take a single one.
            if (uCA > 0.0005) {
                vec2 dir = d > 0.001 ? (c / d) * (uCA * d * d * 4.0) / uAspect : vec2(0.0);
                col = vec3(
                    texture(tDiffuse, vUv + dir).r,
                    texture(tDiffuse, vUv).g,
                    texture(tDiffuse, vUv - dir).b
                );
            } else {
                col = texture(tDiffuse, vUv).rgb;
            }

            col *= uExposure * (1.0 - uVig * smoothstep(0.35, 1.10, d));
            col = encode(toneMap(col));

            // Grain and dither go on after the encode, where equal steps look equal. PCG-style
            // integer hash: exact on every GPU, and no sin() per pixel. The dither is one
            // 8-bit step, always on: without it the wide bloom gradients show as rings.
            uvec2 q = uvec2(gl_FragCoord.xy) ^ uvec2(floatBitsToUint(uTime * 0.71));
            q.x ^= q.y * 1664525u + 1013904223u;
            q.x ^= q.x >> 16u;
            q.x *= 0x45d9f3bu;
            q.x ^= q.x >> 16u;
            float noise = float(q.x & 0xffffffu) / float(0xffffffu) - 0.5;
            float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
            col += noise * (1.0 / 255.0 + uGrain * (0.35 + luma));

            fragColor = vec4(col, 1.0);
        }
`;

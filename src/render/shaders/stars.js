/**
 * Background starfield (GLSL ES 3.00). Stars twinkle a little, and when the
 * singularity is on screen its mass bends their light too: they drift outward around
 * the hole as the camera moves, and none is ever seen inside the shadow.
 *
 * @module render/shaders/stars
 */
import { LENS_GLSL } from './lens.js';

export const STAR_VERTEX_SHADER = /* glsl */`
    precision highp float;
    uniform float uTime, uPixel, uHole;
    in vec3 color;
    out vec3 vLight;
    ${LENS_GLSL}

    void main() {
        vec3 mv = (modelViewMatrix * vec4(position, 1.0)).xyz;
        float visible = 1.0;
        if (uHole > 0.01) mv = lensed(mv, (viewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz, uHole, 0.0, visible);
        float mag = dot(color, vec3(0.3333));
        float phase = dot(position, vec3(0.37, 0.71, 0.53));
        vLight = color * 1.6 * min(visible, 1.5) * (0.82 + 0.18 * sin(uTime * (0.7 + fract(phase) * 1.6) + phase));
        gl_PointSize = (2.0 + 3.2 * mag * mag) * uPixel;
        gl_Position = projectionMatrix * vec4(mv, 1.0);
    }
`;

export const STAR_FRAGMENT_SHADER = /* glsl */`
    precision mediump float;
    in vec3 vLight;
    out vec4 fragColor;
    void main() {
        vec2 p = gl_PointCoord * 2.0 - 1.0;
        float d = max(0.0, 1.0 - dot(p, p));
        fragColor = vec4(vLight * d * d, 1.0);
    }
`;

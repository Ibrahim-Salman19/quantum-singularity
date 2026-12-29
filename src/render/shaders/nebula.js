/**
 * Nebula backdrop (GLSL ES 3.00).
 *
 * The clouds are domain-warped noise, far too dear to evaluate per pixel per frame, so
 * they are baked once at start-up into a small panorama: red holds density, green picks
 * the colour. Each frame then costs one texture fetch per pixel, and the colours still
 * follow the palette because they are looked up in the live ramp.
 *
 * The backdrop is also where the hole is black. Every view ray is bent by the
 * singularity's mass before the panorama is sampled, and a ray that would come within
 * the critical impact parameter never comes back.
 *
 * @module render/shaders/nebula
 */

export const FULLSCREEN_VERTEX_SHADER = /* glsl */`
    out vec2 vUv;
    void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export const NEBULA_BAKE_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    precision highp int;
    in vec2 vUv;
    out vec4 fragColor;

    float hash(ivec3 p) {
        uvec3 v = uvec3(p) * 1664525u + 1013904223u;
        v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
        v ^= v >> 16u;
        v.x += v.y * v.z;
        return float(v.x >> 8u) / 16777216.0;
    }
    float noise(vec3 p) {
        ivec3 i = ivec3(floor(p));
        vec3 f = fract(p), u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
        const ivec2 k = ivec2(0, 1);
        return mix(
            mix(mix(hash(i + k.xxx), hash(i + k.yxx), u.x), mix(hash(i + k.xyx), hash(i + k.yyx), u.x), u.y),
            mix(mix(hash(i + k.xxy), hash(i + k.yxy), u.x), mix(hash(i + k.xyy), hash(i + k.yyy), u.x), u.y), u.z);
    }
    float fbm(vec3 p) {
        float a = 0.5, s = 0.0;
        for (int i = 0; i < 6; i++) { s += a * noise(p); p = p * 2.03 + 17.1; a *= 0.52; }
        return s;
    }
    void main() {
        // Noise lives on the sphere of directions, so the panorama has no seam or pinched pole.
        float lon = vUv.x * 6.28318530718, lat = (vUv.y - 0.5) * 3.14159265359;
        vec3 d = vec3(cos(lat) * cos(lon), sin(lat), cos(lat) * sin(lon));
        vec3 q = d * 2.1 + 40.0;
        vec3 warp = vec3(fbm(q), fbm(q + 5.2), fbm(q + 9.7)) - 0.5;
        float cloud = fbm(q + warp * 2.6);
        float wisp = 1.0 - abs(2.0 * fbm(q * 2.2 + warp * 4.0) - 1.0);
        // Multiplied out: this is negative over half the sky, and pow() of that is undefined.
        float tilt = dot(d, normalize(vec3(0.35, 0.86, 0.36))) * 2.1;
        float band = exp(-tilt * tilt);
        float density = smoothstep(0.40, 0.86, cloud + 0.16 * band) * (0.35 + 0.65 * band);
        density *= 0.45 + 0.85 * wisp * wisp * wisp;
        fragColor = vec4(density, clamp(0.5 + warp.x * 2.2, 0.0, 1.0), 0.0, 1.0);
    }
`;

export const NEBULA_VERTEX_SHADER = /* glsl */`
    out vec3 vRay;
    flat out vec3 vHole;
    void main() {
        vRay = (inverse(projectionMatrix) * vec4(position.xy, 1.0, 1.0)).xyz;
        vHole = (viewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        gl_Position = vec4(position.xy, 0.0, 1.0);
    }
`;

export const NEBULA_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    uniform sampler2D uSky;
    uniform vec3 uRamp[5];
    uniform float uHole, uLevel;
    uniform mat3 uSkyMatrix;
    in vec3 vRay;
    flat in vec3 vHole;
    out vec4 fragColor;

    void main() {
        vec3 ray = normalize(vRay);
        float lit = 1.0;
        float toHole = length(vHole);
        vec3 axis = vHole / toHole;
        float along = dot(ray, axis);
        if (uHole > 0.01 && along > 0.05) {
            vec3 off = ray / along - axis;                      // where the ray crosses the lens plane
            float b = max(length(off), 1e-4) * toHole;
            float einstein2 = 4.0 * uHole / 5.19615242 * toHole;
            lit = smoothstep(0.985, 1.015, b / uHole);
            ray = normalize(axis + off * (1.0 - einstein2 / (b * b)));
        }
        vec3 d = uSkyMatrix * ray;
        vec2 uv = vec2(atan(d.z, d.x) / 6.28318530718 + 0.5, asin(clamp(d.y, -1.0, 1.0)) / 3.14159265359 + 0.5);
        vec2 sky = textureLod(uSky, uv, 0.0).rg;
        vec3 tint = mix(uRamp[0] * 1.5, uRamp[1] * 0.8 + uRamp[2] * 0.12, sky.g);
        fragColor = vec4(tint * sky.r * sky.r * uLevel * lit, 1.0);
    }
`;

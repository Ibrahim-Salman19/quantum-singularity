/**
 * Particle field shaders (GLSL ES 3.00).
 *
 * There is no position attribute: the vertex shader derives every particle from its
 * shuffled index, an integer hash of its vertex id and the live uniforms, so the CPU
 * uploads nothing per frame. Each shape returns a Body: where the particle is, which
 * way it is moving, and how hot and bright it is there.
 *
 * Light is conserved. A sprite that would be smaller than a pixel is drawn at the
 * smallest size that does not shimmer and dimmed by the area it gained, and a streak is
 * dimmed by how far it is stretched, so brightness means density at every resolution,
 * zoom level and particle budget.
 *
 * Every value here ends up in an HDR buffer that the bloom pass blurs, so a single NaN
 * would cover the screen. GLSL leaves pow() of a negative number undefined, and sin() and
 * cos() may overshoot 1 by a little: use wave() below, never 0.5 + 0.5 * cos(x) inside a
 * pow(). tests/exposure.spec.ts draws every shape with maths that loose.
 *
 * @module render/shaders/particles
 */
import { LENS_GLSL } from './lens.js';
import { LORENZ_SAMPLES, LORENZ_ORBITS } from '../lorenz.js';

export const PARTICLE_VERTEX_SHADER = /* glsl */`
    precision highp float;
    precision highp int;
    precision highp sampler2D;
    #define PI  3.14159265358979
    #define TAU 6.28318530717959
    #define GOLDEN_ANGLE 2.39996322972865332

    uniform float uTime;                    // field clock, already scaled by Time Warp
    uniform float uOrbit;                   // integrated orbital phase (Time Warp x Spacetime Warp)
    uniform int   uShapeA, uShapeB;         // the two shapes being blended
    uniform float uMorph;                   // 0 = all A, 1 = all B
    uniform float uBirth;                   // 0..1, the opening collapse
    uniform float uScale, uJetPower, uChaos;
    uniform float uPSize, uCoverage, uPixel, uViewportHeight;
    uniform float uStretch;                 // longest streak, as a multiple of its width
    uniform vec3  uRamp[5];
    uniform sampler2D uLorenz;
    uniform vec3  uHandPos;
    uniform float uHandInfl;
    // Live microphone bands (0..1, smoothed on the CPU): bass swells the field, treble
    // feeds the turbulence, mid heats the colours, pulse is a decaying beat impulse.
    uniform float uAudioBass, uAudioTreble, uAudioMid, uAudioPulse;

    in float aIndex;
    out vec3 vLight;
    flat out vec4 vSprite;                  // streak direction (xy), 1/major, 1/minor in sprite units

    struct Body {
        vec3  p;        // position
        vec3  v;        // half-length of the motion streak, along the flow
        float heat;     // 0..1 position in the palette ramp
        float lum;      // relative light output
        float size;     // relative sprite size
        float beta;     // orbital speed as a fraction of c, for Doppler beaming
    };

    ${LENS_GLSL}

    // PCG3D: three well-mixed uniform values from three integers, identical on every GPU.
    vec3 hash3(uint id, uint stream) {
        uvec3 v = uvec3(id, stream, id ^ 0x9e3779b9u) * 1664525u + 1013904223u;
        v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
        v ^= v >> 16u;
        v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
        return vec3(v >> 8u) / 16777216.0;
    }

    vec2 gaussian(vec2 u) {
        float r = sqrt(-2.0 * log(max(u.x, 1e-5)));
        return r * vec2(cos(TAU * u.y), sin(TAU * u.y));
    }

    vec3 curl(vec3 p, float t) {
        return vec3(
            cos(p.y + t*.7)*sin(p.z*1.1) - sin(p.y*.9)*cos(p.z + t*.5),
            cos(p.z + t*.6)*sin(p.x*1.2) - sin(p.z*.8)*cos(p.x + t*.6),
            cos(p.x + t*.8)*sin(p.y)     - sin(p.x*1.1)*cos(p.y + t*.7)
        );
    }

    // 0..1 cosine wave that is never below 0, whatever the precision of cos().
    float wave(float x) { return max(0.0, 0.5 + 0.5 * cos(x)); }

    // Picks one component without indexing a vector by a variable, which some mobile
    // drivers get wrong when it is written to.
    vec4 axisMask(int axis) { return vec4(equal(ivec4(0, 1, 2, 3), ivec4(axis))); }

    float spinAngle() { return uTime * 0.12 + 2.6; }
    mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }

    // ── 1. Singularity ───────────────────────────────────────────────────────────────
    // A thin Keplerian disk (angular speed falls as r^-1.5) with a two-armed density
    // wave, and a pair of helical jets along the spin axis.
    Body singularity(float n, vec3 r, vec3 q) {
        Body b;
        if (r.z < 0.10) {
            float up = r.x < 0.5 ? -1.0 : 1.0;
            float s = fract(q.x + uTime * (0.10 + 0.05 * q.y));
            float h = 1.02 + 6.4 * s * (0.35 + 0.75 * uJetPower);
            vec2  g = gaussian(vec2(r.y, q.z));
            float strand = floor(q.y * 2.0) * PI + s * 15.0 - uTime * 2.6;
            float w = 0.05 + 0.34 * pow(s, 0.85);
            vec2  c = vec2(cos(strand), sin(strand)) * w * 0.62 + g * w * 0.30;
            b.p = vec3(c.x, up * h, c.y) * uScale;
            b.v = vec3(-sin(strand) * w, up * 0.6, cos(strand) * w) * uScale * 0.06;
            // Material leaves in pulses, so the jet carries knots of light outward.
            float knots = 0.55 + 0.75 * pow(wave(s * 34.0 - uTime * 3.4 - 0.5 * PI), 3.0);
            b.heat = 0.10 + 0.55 * (1.0 - s) * (1.0 - s);
            b.lum = pow(1.0 - s, 1.6) * knots * 1.5 * min(uJetPower * 1.6, 1.8) * (1.0 + uAudioBass);
            b.size = 0.85 + 0.5 * s;
            b.beta = 0.0;
            return b;
        }
        float x = 1.24 + 4.1 * pow(n, 1.5);
        float orbital = pow(1.24 / x, 1.5);
        float th = r.x * TAU + uOrbit * 1.9 * orbital;
        vec2  g = gaussian(vec2(r.y, q.x));
        x += 0.02 * g.y;
        float lift = 0.016 * x * g.x + 0.012 * uChaos * x * x * sin(2.0 * th + x * 1.7 - uTime * 0.9);
        b.p = vec3(x * cos(th), lift, x * sin(th)) * uScale;
        b.v = vec3(-sin(th), 0.0, cos(th)) * uScale * x * 0.035;
        // Spiral density wave: a pattern the gas moves through, not a mark it carries, so
        // it never winds up however long the field has been running.
        float arm = wave(2.0 * th + 6.2 * log(x) - uTime * 0.55);
        float ring = 0.62 + 0.38 * sin(x * 17.0 + 2.6 * sin(x * 4.1) + 1.4 * sin(x * 9.7));
        float edge = smoothstep(1.20, 1.42, x) * smoothstep(5.5, 3.2, x);
        b.heat = 1.04 * pow(1.24 / x, 0.98) - 0.07 + 0.10 * (arm - 0.5);
        b.lum = 0.62 * edge * pow(1.24 / x, 0.25) * mix(0.35, 1.55, arm * arm) * ring;
        b.size = 0.85 + 0.20 * x;
        b.beta = 0.42 * sqrt(1.24 / x);
        return b;
    }

    // ── 2. Quantum Lotus ─────────────────────────────────────────────────────────────
    // Five whorls of petals, each set turned from the last by the golden angle. The
    // flower opens and closes in a slow wave that starts at the heart.
    Body lotus(float n, vec3 r, vec3 q) {
        Body b;
        b.beta = 0.0;
        if (r.z < 0.05) {
            // Stamens: fine upright filaments with lit tips.
            float k = floor(r.x * 46.0);
            float a = k * GOLDEN_ANGLE, s = sqrt(q.x);
            float lean = 0.10 + 0.34 * fract(k * 0.618);
            float tall = 0.62 + 0.40 * fract(k * 0.7549), tip = smoothstep(0.86, 1.0, s);
            float R = sin(lean) * s * tall;
            b.p = vec3(cos(a) * R, 0.10 + cos(lean) * s * tall - 0.80, sin(a) * R) * uScale;
            b.v = vec3(cos(a) * sin(lean), cos(lean), sin(a) * sin(lean)) * uScale * 0.03;
            b.heat = 0.80 + 0.20 * tip;
            b.lum = 0.25 + 1.3 * tip;
            b.size = 0.9 + 0.5 * tip;
            return b;
        }
        if (r.z > 0.93) {
            // Ripples spreading on the water the flower floats on.
            float R = 0.6 + 4.4 * sqrt(r.x), a = r.y * TAU;
            float crest = wave(R * 9.0 - uTime * 2.0);
            b.p = vec3(R * cos(a), -0.98 + 0.03 * crest, R * sin(a)) * uScale;
            b.v = vec3(-sin(a), 0.0, cos(a)) * uScale * 0.07;
            b.heat = 0.06 + 0.16 * crest;
            b.lum = pow(crest, 5.0) * smoothstep(5.0, 1.6, R) * 2.0;
            b.size = 1.0;
            return b;
        }
        // Outer whorls are larger, so they get proportionally more particles.
        float layer = floor(5.0 * pow(r.x, 0.72));
        float f = layer / 4.0;
        float count = 5.0 + 2.0 * layer;
        float slot = r.y * count;
        float turn = floor(slot) / count * TAU + layer * GOLDEN_ANGLE + 0.05 * uTime;
        float v = fract(slot) * 2.0 - 1.0;
        float u = pow(n, 0.70);
        // A third of the light traces the outline, and part of the rest gathers into veins.
        float outline = step(q.x, 0.24), vein = step(0.62, q.x);
        v = mix(v, sign(v) * (1.0 - 0.035 * q.y), outline);
        v = mix(v, (floor(v * 4.0) + 0.5) / 4.0 * (0.35 + 0.65 * u) + 0.012 * (q.y - 0.5), vein);
        float bloom = 0.5 + 0.5 * sin(uTime * 0.45 - f * 1.3);
        float len = mix(1.35, 3.10, f);
        float open = mix(0.42, 1.38, f) + 0.22 * bloom * (0.35 + f);   // lean of the petal at its base
        float bend = mix(0.95, 0.80, f) - 0.20 * bloom;                // how far it curls back up
        float a = open - bend * 0.5 * u;
        float along = len * u;
        float R = sin(a) * along + 0.10, y = cos(a) * along;
        float width = len * 0.40 * pow(max(sin(PI * pow(u, 0.80)), 0.0), 0.72) * (1.0 - 0.18 * u);
        float cup = 0.62 * width * v * v;                              // edges fold up toward the heart
        vec2  radial = vec2(R - cup * cos(a), y + cup * sin(a) - 0.80);
        float side = width * v;
        float ct = cos(turn), st = sin(turn);
        b.p = vec3(radial.x * ct - side * st, radial.y, radial.x * st + side * ct) * uScale;
        b.v = vec3(sin(a) * ct, cos(a), sin(a) * st) * uScale * 0.045;
        b.heat = mix(0.80, 0.14, f) + 0.30 * (u - 0.45) + 0.16 * outline;
        b.lum = (0.42 + 1.5 * outline + 0.55 * vein) * smoothstep(0.0, 0.16, u) * mix(0.42, 1.0, f);
        b.size = mix(1.0, 0.80, outline);
        return b;
    }

    // ── 3. Tesseract ─────────────────────────────────────────────────────────────────
    // The 32 edges, 24 faces and 16 vertices of a 4D hypercube, turned in two planes that
    // both contain the fourth axis and then projected 4D to 3D in perspective.
    Body tesseract(float n, vec3 r, vec3 q) {
        Body b;
        b.beta = 0.0;
        uint  bits = uint(q.x * 16.0);
        vec4  corner = vec4(uvec4(bits, bits >> 1u, bits >> 2u, bits >> 3u) & 1u) * 2.0 - 1.0;
        vec4  p = corner, dir = vec4(0.0);
        int   axis = int(r.x * 4.0);
        float kind = r.z;
        b.size = 1.0;
        if (kind < 0.62) {                              // edges, with light running along them
            float s = fract(n + uTime * 0.045 * (corner.x * corner.y));
            dir = axisMask(axis);
            p = mix(p, vec4(s * 2.0 - 1.0), dir);
            float pulse = pow(wave(TAU * (s * 2.0 - uTime * 0.16) + corner.z), 6.0);
            b.lum = 0.75 + 1.9 * pulse;
        } else if (kind < 0.94) {                       // faces, drawn as a fine lattice
            int other = (axis + 1 + int(r.y * 3.0)) & 3;
            dir = axisMask(axis);
            p = mix(p, vec4(n * 2.0 - 1.0), dir);
            p = mix(p, vec4((floor(q.z * 9.0) + 0.5) / 4.5 - 1.0), axisMask(other));
            b.lum = 0.26;
        } else {                                        // vertices
            b.lum = 1.7;
            b.size = 1.5;
        }
        p.xz *= rot(0.35);
        p.xw = rot(uTime * 0.46) * p.xw;  dir.xw = rot(uTime * 0.46) * dir.xw;
        p.yw = rot(uTime * 0.29) * p.yw;  dir.yw = rot(uTime * 0.29) * dir.yw;
        float w = 1.0 / (3.1 - p.w);
        float breath = 1.0 + 0.05 * sin(uTime * 0.9);
        float k = 4.5 * breath * w;
        vec2  g = gaussian(vec2(r.y, q.y));
        float spread = (kind >= 0.94 ? 0.055 : 0.010) + 0.020 * uChaos;
        b.p = (p.xyz * k + vec3(g, g.x * g.y) * spread) * uScale;
        b.v = (dir.xyz + p.xyz * dir.w * w) * k * uScale * 0.030;
        b.heat = 0.5 + 0.30 * p.w + 0.10 * (kind < 0.62 ? 1.0 : -1.0);
        b.lum *= 0.20 + 0.62 * smoothstep(-2.0, 2.0, p.w);
        return b;
    }

    // ── 4. Clifford attractor ────────────────────────────────────────────────────────
    // The map itself, iterated from a random start: x' = sin(a y) + c cos(a x),
    // y' = sin(b x) + d cos(b y). Seven steps land every particle on the attractor. Its
    // depth is a delay embedding, taken from the iterate before. The four coefficients
    // drift slowly, which makes particles stream along the sheets.
    Body clifford(float n, vec3 r, vec3 q) {
        Body b;
        float a = 1.50 + 0.10 * sin(uTime * 0.11), bb = -1.80 + 0.08 * sin(uTime * 0.083 + 1.0);
        float c = 1.60 + 0.12 * sin(uTime * 0.071 + 2.0), d = 0.90 + 0.14 * sin(uTime * 0.097 + 4.0);
        vec2 z = (vec2(n, r.x) - 0.5) * 3.2, prev = z;
        for (int i = 0; i < 7; i++) {
            prev = z;
            z = vec2(sin(a * z.y) + c * cos(a * z.x), sin(bb * z.x) + d * cos(bb * z.y));
        }
        // The Jacobian of the last step maps a direction to the local flow along the sheet.
        vec2 grad = vec2(a * cos(a * prev.y) - c * a * sin(a * prev.x), bb * cos(bb * prev.x) - d * bb * sin(bb * prev.y));
        float depth = sin(0.5 * a * prev.x + prev.y);
        b.p = vec3(z.x * 1.12, depth * 1.15, z.y * 1.12) * uScale * 1.12;
        b.p = b.p.xzy;
        b.v = vec3(grad.x, grad.y, 0.0) * uScale * 0.006;
        float speed = length(z - prev);
        b.heat = 0.10 + 0.24 * speed + 0.16 * depth;
        b.lum = 0.8;
        b.size = 0.85;
        b.beta = 0.0;
        return b;
    }

    // ── 5. Hopf fibration ────────────────────────────────────────────────────────────
    // Every fibre is a circle in S3 lying over one point of S2. Fibres over a circle of
    // latitude fill a torus, and any two of them are linked exactly once. A slow rotation
    // of S3 carries the nested tori through one another.
    Body hopf(float n, vec3 r, vec3 q) {
        Body b;
        float torus = floor(r.x * 4.0);
        float eta = 0.34 + 0.27 * torus;
        float fibres = 14.0 + 6.0 * torus;
        float sheen = step(0.80, r.z);                  // a fifth fills the surfaces in faintly
        float phi = mix((floor(r.y * fibres) + 0.5) / fibres, r.y, sheen);
        float u = n * TAU + uTime * 0.35;
        float ph = phi * TAU + uTime * 0.10;
        vec4 s = vec4(cos(eta) * vec2(cos(u + ph), sin(u + ph)), sin(eta) * vec2(cos(u), sin(u)));
        vec4 t = vec4(cos(eta) * vec2(-sin(u + ph), cos(u + ph)), sin(eta) * vec2(-sin(u), cos(u)));
        mat2 turn = rot(0.62 * sin(uTime * 0.17));
        s.yw = turn * s.yw;  t.yw = turn * t.yw;
        float k = 1.0 / (1.0 - 0.86 * s.w);
        vec2  g = gaussian(vec2(q.x, q.y));
        b.p = (vec3(s.x, s.z, s.y) * k * 1.34 + vec3(g, g.x * g.y) * (0.008 + 0.02 * uChaos)) * uScale;
        b.v = (vec3(t.x, t.z, t.y) + vec3(s.x, s.z, s.y) * k * 0.86 * t.w) * k * uScale * 0.06;
        b.heat = 0.06 + 0.90 * abs(fract(phi + 0.13 * torus + uTime * 0.02) * 2.0 - 1.0);
        float glide = pow(wave(u * 2.0 - uTime * 1.3 + phi * TAU * 3.0), 4.0);
        b.lum = mix(0.36 + 0.90 * glide, 0.13, sheen);
        b.size = 1.0;
        b.beta = 0.0;
        return b;
    }

    // ── 6. Lorenz manifold ───────────────────────────────────────────────────────────
    // Particles ride orbits integrated on the CPU at start-up (src/render/lorenz.js).
    Body lorenz(float n, vec3 r, vec3 q) {
        Body b;
        float ph = fract(n + uTime * 0.026);
        float at = ph * float(${LORENZ_SAMPLES - 2});
        int   i = int(at), row = int(r.x * float(${LORENZ_ORBITS}));
        vec4  p0 = texelFetch(uLorenz, ivec2(i, row), 0);
        vec4  p1 = texelFetch(uLorenz, ivec2(i + 1, row), 0);
        vec4  p = mix(p0, p1, at - float(i));
        vec2  g = gaussian(vec2(r.y, q.x));
        b.p = (p.xyz * vec3(3.0, 2.35, 2.5) + vec3(g, g.x * g.y) * (0.006 + 0.03 * uChaos)) * uScale;
        b.v = (p1.xyz - p0.xyz) * uScale * 2.2;
        // Edge-on, a butterfly is a line. Cancel the field's steady turn and sway instead.
        mat2 face = rot(-0.70 + 0.42 * sin(uTime * 0.15) - spinAngle());
        b.p.xz = face * b.p.xz;  b.v.xz = face * b.v.xz;
        b.heat = 0.50 + 0.42 * tanh(p.x * 2.6) * (0.75 + 0.25 * p.w) + 0.25 * (p.w - 0.35);
        // Orbits are cut at the end of the texture; fade there so the jump back is unseen.
        b.lum = (0.34 + 0.60 * p.w) * smoothstep(0.0, 0.015, ph) * smoothstep(1.0, 0.985, ph);
        b.size = 0.9;
        b.beta = 0.0;
        return b;
    }

    Body body(int shape, float n, vec3 r, vec3 q) {
        if (shape == 0) return singularity(n, r, q);
        if (shape == 1) {
            // Authored at petal length 1 to 3; enlarged to fill the frame like the others.
            Body b = lotus(n, r, q);
            b.p *= 1.22;  b.v *= 1.22;  b.lum *= 1.10;
            return b;
        }
        if (shape == 2) return tesseract(n, r, q);
        if (shape == 3) return clifford(n, r, q);
        if (shape == 4) return hopf(n, r, q);
        return lorenz(n, r, q);
    }

    vec3 ramp(float x) {
        float s = clamp(x, 0.0, 1.0) * 4.0;
        int   i = min(int(s), 3);
        return mix(uRamp[i], uRamp[i + 1], s - float(i));
    }

    const float FAINT = 0.016;    // peak light, where display white is 1

    void main() {
        uint  id = uint(gl_VertexID);
        vec3  r = hash3(id, 1u), q = hash3(id, 2u), e = hash3(id, 3u);
        float n = aIndex;

        Body  b = body(uShapeA, n, r, q);
        float hole = uShapeA == 0 ? 1.0 : 0.0;
        float stray = 0.0;
        if (uMorph > 0.0002) {
            // Particles leave at different moments and take a curved path, so one shape
            // comes apart into dust and the next one condenses out of it.
            Body  c = body(uShapeB, n, r, q);
            float m = smoothstep(0.0, 1.0, clamp(uMorph * 1.7 - 0.7 * e.x, 0.0, 1.0));
            stray = 4.0 * m * (1.0 - m);
            b.p = mix(b.p, c.p, m);  b.v = mix(b.v, c.v, m);
            b.heat = mix(b.heat, c.heat, m);  b.lum = mix(b.lum, c.lum, m);
            b.size = mix(b.size, c.size, m);  b.beta = mix(b.beta, c.beta, m);
            hole = mix(hole, uShapeB == 0 ? 1.0 : 0.0, uMorph);
        }

        vec3 pos = b.p;
        float churn = uChaos * (1.0 + uAudioTreble * 0.9);
        vec3 flow = curl(pos / uScale * 1.15 + 3.1, uTime * 0.7);
        pos += flow * uScale * (0.085 * churn + 0.55 * stray);
        // Finer eddies. Below this they move a particle by less than a pixel.
        if (churn > 0.25) pos += curl(pos / uScale * 3.4, uTime * 1.1) * uScale * 0.028 * churn * churn;
        pos *= 1.0 + uAudioBass * 0.09;
        // A beat sends a shell outward through the shape: the pulse decays from 1 to 0, so
        // what is left of it says how far the shell has travelled.
        if (uAudioPulse > 0.01) {
            float shell = length(pos) / uScale - 6.0 * (1.0 - uAudioPulse);
            float crest = uAudioPulse * exp(-shell * shell * 2.5);
            pos *= 1.0 + 0.16 * crest;
            b.lum *= 1.0 + 1.1 * crest;
            b.heat += 0.25 * crest;
        }

        if (uBirth < 1.0) {
            // Opening collapse: cold dust spirals in from far outside and lights up.
            float m = smoothstep(0.0, 1.0, clamp(uBirth * 1.6 - 0.6 * e.y, 0.0, 1.0));
            float z = e.z * 2.0 - 1.0, a = e.x * TAU, far = uScale * (3.0 + 6.5 * e.y);
            vec3  dust = vec3(sqrt(1.0 - z * z) * vec2(cos(a), sin(a)), z * 0.6).xzy * far;
            pos = mix(dust, pos, m);
            pos.xz = rot((1.0 - m) * 1.9) * pos.xz;
            b.heat *= mix(0.45, 1.0, m);
            b.lum *= mix(0.60, 1.0, m);
            hole *= smoothstep(0.35, 0.95, uBirth);
        }

        // Tilt the field, then let it precess slowly about the vertical.
        const float TILT = 0.16;
        mat2 tilt = rot(TILT), spin = rot(spinAngle());
        pos.yz = tilt * pos.yz;  b.v.yz = tilt * b.v.yz;
        pos.xz = spin * pos.xz;  b.v.xz = spin * b.v.xz;

        vec3 mv = (modelViewMatrix * vec4(pos, 1.0)).xyz;
        vec3 vel = mat3(modelViewMatrix) * b.v;

        // Pointer or fingertip: a vortex on the line of sight through it, so every
        // particle under the cursor responds whatever its depth.
        if (uHandInfl > 0.005) {
            vec3  hand = (viewMatrix * vec4(uHandPos, 1.0)).xyz;
            float k = mv.z / min(hand.z, -1.0);
            vec2  off = mv.xy - hand.xy * k;
            float reach = uScale * 1.25 * k;
            float grip = uHandInfl * exp(-dot(off, off) / (reach * reach));
            mat2  whirl = rot(grip * 1.7);
            mv.xy = hand.xy * k + whirl * off * (1.0 - 0.42 * grip);
            vel.xy = whirl * vel.xy;
            b.lum *= 1.0 + 0.7 * grip;
            b.heat += 0.16 * grip;
        }

        // Relativistic beaming: gas coming toward the camera is brighter and hotter.
        if (b.beta > 0.0) {
            float toward = dot(vel, -mv) / max(length(vel) * length(mv), 1e-6);
            float doppler = sqrt(1.0 - b.beta * b.beta) / (1.0 - b.beta * toward);
            b.lum *= pow(doppler, 3.0);
            b.heat += 0.22 * (doppler - 1.0);
        }

        // Bend the light. A share of the particles shows the second image instead.
        float radius = uScale * hole, magnified = 1.0;
        if (radius > 0.01) {
            vec3  centre = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
            // Not the jets: seen from the side their second image is a stub at each pole.
            float second = step(0.86, e.z) * step(0.10, r.z);
            vec3  bent = lensed(mv, centre, radius, second, magnified);
            float ignored;
            vel = lensed(mv + vel, centre, radius, second, ignored) - bent;
            mv = bent;
        }

        float px = projectionMatrix[1][1] * uViewportHeight * 0.5 / max(-mv.z, 1.0);
        // Sprites grow with the shape, a little slower than it does, so a large one stays full.
        float minor = 0.115 * uPSize * uCoverage * b.size * pow(uScale / 18.0, 0.8) * px;
        float drawn = clamp(minor, 0.60 * uPixel, 4.5 * uPixel);
        // Screen-space streak: the velocity's component across the line of sight.
        vec2  streak = (vel.xy - mv.xy * (vel.z / min(mv.z, -1.0))) * px;
        float stretch = length(streak);
        float major = clamp(sqrt(drawn * drawn + stretch * stretch), drawn, drawn * uStretch);
        float shrink = min(minor / drawn, 1.0);

        b.heat += uAudioMid * 0.22;
        float spark = 0.80 + 0.20 * sin(uTime * (3.0 + 6.0 * e.x) + e.y * TAU);
        // One particle in sixty is an ember: larger and brighter, for scale and sparkle.
        float ember = step(0.984, e.y);
        float light = b.lum * magnified * spark * shrink * shrink * drawn / major;
        light *= (1.0 + 3.5 * ember) * (1.0 + uAudioPulse * 0.30 + uAudioTreble * 0.15);
        light = light > 0.0 && light < 1e4 ? light : 0.0;     // false for NaN too
        vLight = ramp(b.heat) * light * 1.17;     // what the sprite's window takes away

        // Particles too faint to see one by one still cost as much to draw as bright ones:
        // on the black hole a third of them gave 5% of the light for 45% of the pixels. Keep
        // a share of those in proportion to their light, and draw each kept one at the floor,
        // so the sum stays the same. The ramp fades a particle in and out; it never pops.
        float peak = max(vLight.r, max(vLight.g, vLight.b));
        bool  drawnAtAll = true;
        if (peak < FAINT) {
            float keep = clamp((peak / FAINT * 1.25 - fract(e.x * 61.7)) * 4.0, 0.0, 1.0);
            vLight *= keep * FAINT / max(peak, 1e-6);
            drawnAtAll = keep > 0.0;
        }
        vSprite = vec4(stretch > 0.01 ? streak / stretch : vec2(1.0, 0.0), 1.0, major / drawn);

        gl_PointSize = 3.6 * major;               // 1.8 sigma each way; the tail beyond costs fill and adds little light
        gl_Position = drawnAtAll && magnified > 0.0 && mv.z < -0.5 ? projectionMatrix * vec4(mv, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
    }
`;

export const PARTICLE_FRAGMENT_SHADER = /* glsl */`
    precision highp float;
    in vec3 vLight;
    flat in vec4 vSprite;
    out vec4 fragColor;

    void main() {
        // An oriented Gaussian. The window reaches zero inside the sprite, so there is no
        // hard edge to see and no need for discard, which would switch off the framebuffer
        // compression tile-based mobile GPUs depend on.
        vec2  p = (gl_PointCoord - 0.5) * vec2(3.6, -3.6);
        vec2  s = vec2(dot(p, vSprite.xy), dot(p, vec2(-vSprite.y, vSprite.x)) * vSprite.w);
        float window = max(0.0, 1.0 - dot(p, p) * 0.3086);
        fragColor = vec4(vLight * exp(-0.5 * dot(s, s)) * window, 1.0);
    }
`;

/**
 * Gravitational lensing, shared by the particle field and the starfield (GLSL ES 3.00).
 *
 * A thin-lens model in view space. For a source at depth D_s behind a mass at depth
 * D_l, seen at impact parameter b, the two images sit at
 *
 *     b' = (b ± sqrt(b² + 4 r_E²)) / 2,   r_E² = 4 M D_ls D_l / D_s
 *
 * The "+" image is why the far side of the accretion disk appears to stand up over the
 * hole; the "-" image lands on the other side and piles up into the photon ring. The
 * shadow has the Schwarzschild radius of the critical photon orbit, 3 sqrt(3) M, which
 * is what `radius` means here. Weak-field deflection is not accurate that close to the
 * hole, so secondary images are placed just outside the shadow instead of where the
 * formula would put them, inside it.
 *
 * Lensing keeps surface brightness and stretches area, so an image that is stretched
 * mu times over carries mu times the light. Particles are points: the stretching
 * spreads them out, and each one has to shine mu times brighter to make up for it.
 *
 * @module render/shaders/lens
 */
export const LENS_GLSL = /* glsl */`
    const float CRITICAL_IMPACT = 5.19615242;   // 3 sqrt(3): shadow radius in units of M

    // p, hole: view space. secondary: 0 or 1. Returns the apparent position; visible
    // light is the magnification mu, and 0 for anything the shadow swallows.
    vec3 lensed(vec3 p, vec3 hole, float radius, float secondary, out float light) {
        light = 1.0;
        float Dl = length(hole);
        vec3  axis = hole / Dl;
        float Ds = dot(p, axis);
        float Dls = Ds - Dl;
        vec3  off = p - axis * Ds;
        float len = length(off);
        vec3  dir = off / max(len, 1e-4);
        // Light that leaves the near side, or circles the hole more than once, ends up in the
        // photon ring as well. It is faint, and what closes the ring into a full circle.
        // A disk seen at a shallow angle crowds its particles toward the two ends of the ring;
        // weighting by how foreshortened each one is spreads the light evenly around it.
        vec3  arm = p - hole;
        float even = secondary > 0.5 ? clamp(0.10 * dot(arm, arm) / max(len * len, 1e-3), 0.0, 1.0) : 1.0;
        float orbiting = 0.55 * exp(-Dls * Dls / (radius * radius * 4.0));
        if (Dls <= 0.0) {
            if (secondary < 0.5) return p;                  // in front of the hole: seen directly
            light = orbiting * even;
            return axis * Ds - dir * radius * 1.02 * Ds / Dl;
        }
        float b = len * Dl / Ds;                            // measured in the lens plane
        float einstein2 = 4.0 * radius / CRITICAL_IMPACT * Dls * Dl / Ds;
        float root = sqrt(b * b + 4.0 * einstein2);
        float image = 0.5 * (b + root);
        float u = max(b / sqrt(max(einstein2, 1e-4)), 0.05);
        float mu = (u * u + 2.0) / (2.0 * u * sqrt(u * u + 4.0));
        if (secondary > 0.5) {
            float weak = 0.5 * (root - b);
            image = -radius * (1.025 + 0.11 * clamp(weak / radius, 0.0, 1.0));
        }
        light = (min(mu + 0.5 - secondary, 2.6) + orbiting * secondary) * even * smoothstep(0.97, 1.02, abs(image) / radius);
        return axis * Ds + dir * image * Ds / Dl;
    }
`;

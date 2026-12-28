/**
 * Quantum Singularity: application entry point.
 *
 * Owns the stateful orchestration: renderer, post-processing chain, UI wiring,
 * camera/microphone lifecycles, adaptive quality and the animation loop. All pure
 * logic (classification, filtering, DSP, URL state, device tiering) lives in
 * sibling modules and is unit-tested under Node; see ARCHITECTURE.md.
 */
import { clamp, clamp01, lerp, smooth01, approach, OneEuroFilter, createLcg } from './core/math.js';
import { computeQualityProfile, parseQualityOverride, pointSizeCompensation } from './core/device-profile.js';
import { createShapeMorph } from './core/shape-morph.js';
import { createStage } from './core/stage.js';
import { createQualityGovernor } from './core/quality-governor.js';
import { GESTURE_LABELS, geometryGestureScores, mediaPipeGestureScores, fuseGestureScores } from './gesture/classifier.js';
import { createAttention, handBounds, RAISED } from './gesture/attention.js';
import { createGrip, createHandFilter, createPointer, handToScreen, palmCenter } from './gesture/controls.js';
import { createGestureEngine } from './gesture/engine.js';
import { createGestureStateMachine, GESTURE_THRESHOLDS } from './gesture/state-machine.js';
import { computeAudioBandBins, computeAudioBands, detectAudioOnset } from './audio/dsp.js';
import { parseShareHash, serializeShareState } from './state/share-link.js';
import { paletteRamp, mixRamps, srgbToLinear } from './render/palettes.js';
import { buildLorenzOrbits, LORENZ_SAMPLES, LORENZ_ORBITS } from './render/lorenz.js';
import { PARTICLE_VERTEX_SHADER, PARTICLE_FRAGMENT_SHADER } from './render/shaders/particles.js';
import { STAR_VERTEX_SHADER, STAR_FRAGMENT_SHADER } from './render/shaders/stars.js';
import {
    FULLSCREEN_VERTEX_SHADER, NEBULA_BAKE_FRAGMENT_SHADER, NEBULA_VERTEX_SHADER, NEBULA_FRAGMENT_SHADER
} from './render/shaders/nebula.js';
import { CINEMATIC_VERTEX_SHADER, CINEMATIC_FRAGMENT_SHADER } from './render/shaders/cinematic.js';
import { createBloomPass } from './render/bloom.js';

let THREE, OrbitControls, EffectComposer, RenderPass, ShaderPass, passes;
try {
    const modules = await Promise.all([
        import('three'),
        import('three/addons/controls/OrbitControls.js'),
        import('three/addons/postprocessing/EffectComposer.js'),
        import('three/addons/postprocessing/RenderPass.js'),
        import('three/addons/postprocessing/ShaderPass.js'),
        import('three/addons/postprocessing/Pass.js')
    ]);
    [THREE] = modules;
    ({ OrbitControls } = modules[1]);
    ({ EffectComposer } = modules[2]);
    ({ RenderPass } = modules[3]);
    ({ ShaderPass } = modules[4]);
    passes = modules[5];
} catch (error) {
    const banner = document.getElementById('fatal-banner');
    banner.textContent = 'The 3D engine could not be loaded. Check your connection and reload the page.';
    banner.classList.add('visible');
    throw error;
}

// ═══════════════════════════════════════════
// 0. CAPABILITIES, DEVICE PROFILE & QUALITY BUDGET
// ═══════════════════════════════════════════
const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const coarsePointerQuery = matchMedia('(pointer: coarse)');
const isMobile = coarsePointerQuery.matches || innerWidth <= 768;

// Read the unmasked GPU renderer string from a throwaway context. Tiering itself is
// pure and unit-tested (src/core/device-profile.js).
function probeRendererName() {
    try {
        const probe = document.createElement('canvas');
        const gl = probe.getContext('webgl2', { powerPreference: 'high-performance' }) ||
                   probe.getContext('webgl', { powerPreference: 'high-performance' });
        if (!gl) return '';
        // Firefox deprecates WEBGL_debug_renderer_info and reports a sanitised
        // name through RENDERER directly; Chromium/Safari need the extension.
        const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
        const name = (debugInfo && gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '';
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return String(name);
    } catch (_) {
        return '';
    }
}

// `?quality=minimal|low|medium|high` pins a tier and locks the adaptive loop, for
// demos, screen capture and reproducible performance comparisons.
const qualityProfile = computeQualityProfile({
    rendererName: probeRendererName(),
    deviceMemory: Number(navigator.deviceMemory) || undefined,
    cores: Number(navigator.hardwareConcurrency) || undefined,
    saveData: Boolean(navigator.connection?.saveData),
    isMobile,
    override: parseQualityOverride(location.search)
});
const { ultraLowTier, lowTier } = qualityProfile;
const adaptiveQualityLocked = qualityProfile.forced;
const INITIAL_BLOOM = qualityProfile.initialBloom;
// Allocate once at the tier's ceiling; adaptive quality then trims draw ranges.
const N = qualityProfile.particleCount;
const SN = qualityProfile.starCount;
const TARGET_FPS = qualityProfile.targetFps;

// Resolution at quality 1. The scale multiplies this, not the screen's own ratio: capped
// after multiplying, a phone with a 2x screen drew the same 1.15x at every quality.
const planDpr = () => Math.min(window.devicePixelRatio || 1, qualityProfile.dprCap);
const MIN_RENDER_SCALE = ultraLowTier ? 0.48 : 0.58;
const governor = createQualityGovernor({
    scale: qualityProfile.initialRenderScale,
    minScale: MIN_RENDER_SCALE,
    maxScale: Math.max(1, Math.min(window.devicePixelRatio || 1, qualityProfile.sharpDprCap) / planDpr()),
    targetFps: TARGET_FPS,
    tolerance: isMobile ? 7 : 8,
    windowMs: ultraLowTier ? 1800 : 2500,
    downCooldownMs: ultraLowTier ? 2200 : 3200,
    upCooldownMs: ultraLowTier ? 4200 : 2400
});

let adaptiveScale = governor.scale;

const effectiveDPR = () => Math.max(planDpr() * adaptiveScale, ultraLowTier ? 0.65 : 0.7);

function supportsWebGL2() {
    try {
        const probe = document.createElement('canvas');
        const gl = probe.getContext('webgl2', { powerPreference: 'high-performance' });
        if (!gl) return false;
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return true;
    } catch (_) {
        return false;
    }
}

if (!supportsWebGL2()) {
    const banner = document.getElementById('fatal-banner');
    banner.textContent = 'This experience requires WebGL 2. Update your browser or enable hardware acceleration.';
    banner.classList.add('visible');
    throw new Error('WebGL 2 is required by current Three.js WebGLRenderer releases.');
}

document.getElementById('hud-particles').textContent = `${Math.round(N / 1000)}K PTS`;
document.getElementById('eng-stat-particles').textContent = `${Math.round(N / 1000)}K`;

// Mobile Drawer Toggle
const controlsPanel  = document.getElementById('controls');
const mobileToggleBtn = document.getElementById('mobile-toggle-btn');

// The compact layout, where the panel is a drawer behind a button. This has to be the
// condition styles.css uses to show that button, not a guess at the device: tablets
// have a coarse pointer but the full layout, so testing for touch hid the panel and
// the button that opens it at the same time.
const compactLayout = matchMedia('(max-width: 768px), (max-height: 480px)');

function controlsOpenOnMobile() {
    return compactLayout.matches && !controlsPanel.classList.contains('collapsed');
}

// While the drawer is open the field moves to the middle of what it leaves free, so a
// setting can be seen working. How far, in shares of the screen; animate() eases there.
// On an upright phone the drawer is a sheet along the bottom (same condition in
// styles.css), and elsewhere it stands at one side.
const sheetLayout = matchMedia('(max-width: 600px) and (min-height: 481px)');
const fieldShift = { x: 0, y: 0 };
function measureFieldShift() {
    fieldShift.x = fieldShift.y = 0;
    if (!controlsOpenOnMobile()) return;
    if (sheetLayout.matches) {
        const top = mobileToggleBtn.getBoundingClientRect().bottom;
        fieldShift.y = 0.5 - (top + controlsPanel.offsetTop) / 2 / innerHeight;
    } else {
        const { left, right } = controlsPanel.getBoundingClientRect();
        fieldShift.x = 0.5 - (left > innerWidth - right ? left / 2 : (right + innerWidth) / 2) / innerWidth;
    }
}

function setMobileControls(open) {
    if (!mobileToggleBtn) return;
    controlsPanel.classList.toggle('collapsed', !open);
    document.body.classList.toggle('controls-open', open);
    mobileToggleBtn.textContent = open ? 'Close controls' : 'Controls';
    mobileToggleBtn.setAttribute('aria-expanded', String(open));
    measureFieldShift();
}

function syncControlsToLayout() {
    setMobileControls(false);
    if (!compactLayout.matches) controlsPanel.classList.remove('collapsed');
}
syncControlsToLayout();
compactLayout.addEventListener?.('change', syncControlsToLayout);

function closeMobileControls() {
    setMobileControls(false);
    mobileToggleBtn?.focus();
}

mobileToggleBtn?.addEventListener('click', () => {
    setMobileControls(controlsPanel.classList.contains('collapsed'));
});

// Tapping the canvas while the drawer is open dismisses it, matching the
// expectation set by every other bottom-sheet style control on mobile.
document.addEventListener('pointerdown', (e) => {
    if (!controlsOpenOnMobile()) return;
    const t = e.target;
    if (t instanceof Node && (controlsPanel.contains(t) || mobileToggleBtn?.contains(t))) return;
    setMobileControls(false);
}, { passive: true });

// ═══════════════════════════════════════════
// 0. GUIDE MODAL - first-visit + re-openable
// ═══════════════════════════════════════════
const guideOverlay  = document.getElementById('guide-overlay');
const modalClose    = document.getElementById('modal-close');
const modalLaunch   = document.getElementById('modal-launch');
const modalContinue = document.getElementById('modal-continue');
const helpBtn       = document.getElementById('help-btn');
const hudHelpBtn    = document.getElementById('hud-help-btn');
const STORAGE_KEY   = 'qs_guide_dismissed_v4';

let isGuideOpen = false;
let prevActiveElement = null;
const backgroundRegions = ['ui', 'nui', 'bottom-hud'];

// The overlay is hidden with opacity/pointer-events, which does NOT remove its
// controls from the tab order. Without `inert` a keyboard user tabbing the page
// landed on five invisible buttons, and `aria-modal="true"` was permanently
// asserted to screen readers. Start inert and only lift it while open.
guideOverlay.setAttribute('inert', '');
guideOverlay.setAttribute('aria-hidden', 'true');

function openGuide() {
    if (isGuideOpen) return;
    dismissIntro();
    if (isEngOpen) closeEng();
    isGuideOpen = true;
    prevActiveElement = document.activeElement;
    for (const id of backgroundRegions) document.getElementById(id)?.setAttribute('inert', '');
    guideOverlay.removeAttribute('inert');
    guideOverlay.removeAttribute('aria-hidden');
    guideOverlay.classList.add('visible');
    modalClose.focus();
}

function closeGuide() {
    if (!isGuideOpen) return;
    isGuideOpen = false;
    guideOverlay.classList.remove('visible');
    guideOverlay.setAttribute('inert', '');
    guideOverlay.setAttribute('aria-hidden', 'true');
    for (const id of backgroundRegions) document.getElementById(id)?.removeAttribute('inert');
    // Focus may have been inside the now-inert overlay; fall back to a sensible
    // anchor rather than dropping focus to <body>.
    const restore = prevActiveElement && prevActiveElement.isConnected && prevActiveElement.offsetParent !== null
        ? prevActiveElement
        : helpBtn;
    restore?.focus?.();
    prevActiveElement = null;
}

// ── First-run welcome. The guide used to open as a modal on arrival, so a first
// visit began with a wall of instructions over a blurred field. Now the field is
// seen first, then a compact non-modal card offers the two ways in. It never
// takes focus, and any way of engaging (a choice, H, Esc, the camera button)
// dismisses it for good.
const introCard = document.getElementById('intro-card');
let introVisible = false;
let introTimer = null;
let isDismissed = false;
try { isDismissed = !!localStorage.getItem(STORAGE_KEY); } catch (e) {}

function scheduleIntro(delayMs) {
    if (isDismissed || introTimer || introVisible) return;
    introTimer = setTimeout(() => {
        introTimer = null;
        if (isDismissed || isGuideOpen || isEngOpen) return;
        introVisible = true;
        introCard.hidden = false;
        document.body.classList.add('greeting');
        requestAnimationFrame(() => requestAnimationFrame(() => introCard.classList.add('visible')));
    }, delayMs);
}

function dismissIntro() {
    if (introTimer) { clearTimeout(introTimer); introTimer = null; }
    if (!isDismissed) {
        isDismissed = true;
        try { localStorage.setItem(STORAGE_KEY, '1'); } catch (e) {}
    }
    if (!introVisible) return;
    introVisible = false;
    document.body.classList.remove('greeting');
    const hadFocus = introCard.contains(document.activeElement);
    introCard.classList.remove('visible');
    setTimeout(() => { if (!introVisible) introCard.hidden = true; }, 520);
    if (hadFocus) helpBtn?.focus();
}

// Reaching for the controls or turning the view is an answer to the card too.
const answerIntro = () => { if (introVisible) dismissIntro(); };
controlsPanel.addEventListener('click', answerIntro);
controlsPanel.addEventListener('input', answerIntro);

document.getElementById('intro-camera').addEventListener('click', () => {
    dismissIntro();
    cameraBtn.focus();
    void enableNeuralLink();
});
document.getElementById('intro-dismiss').addEventListener('click', dismissIntro);
document.getElementById('intro-guide').addEventListener('click', () => { dismissIntro(); openGuide(); });

modalClose.addEventListener('click', closeGuide);
modalLaunch.addEventListener('click', () => { closeGuide(); void enableNeuralLink(); });
modalContinue.addEventListener('click', closeGuide);
helpBtn.addEventListener('click', openGuide);
hudHelpBtn.addEventListener('click', openGuide);

guideOverlay.addEventListener('pointerdown', (e) => {
    if (e.target === guideOverlay) closeGuide();
});

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

guideOverlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !isGuideOpen) return;
    const focusables = [...guideOverlay.querySelectorAll(FOCUSABLE_SELECTOR)]
        // getClientRects() is reliable for position:fixed elements, unlike offsetParent.
        .filter(el => el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); }
    else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
});

// ── Engineering notes modal: same open/close/focus-trap shape as the guide
// modal above, kept as a parallel implementation rather than a shared
// abstraction so each stays simple to follow on its own.
const engOverlay = document.getElementById('eng-overlay');
const engClose   = document.getElementById('eng-close');
const engBtn     = document.getElementById('eng-btn');

let isEngOpen = false;
let prevEngActiveElement = null;

engOverlay.setAttribute('inert', '');
engOverlay.setAttribute('aria-hidden', 'true');

function openEng() {
    if (isEngOpen) return;
    if (isGuideOpen) closeGuide();
    isEngOpen = true;
    prevEngActiveElement = document.activeElement;
    for (const id of backgroundRegions) document.getElementById(id)?.setAttribute('inert', '');
    engOverlay.removeAttribute('inert');
    engOverlay.removeAttribute('aria-hidden');
    engOverlay.classList.add('visible');
    engClose.focus();
}

function closeEng() {
    if (!isEngOpen) return;
    isEngOpen = false;
    engOverlay.classList.remove('visible');
    engOverlay.setAttribute('inert', '');
    engOverlay.setAttribute('aria-hidden', 'true');
    for (const id of backgroundRegions) document.getElementById(id)?.removeAttribute('inert');
    const restore = prevEngActiveElement && prevEngActiveElement.isConnected && prevEngActiveElement.offsetParent !== null
        ? prevEngActiveElement
        : engBtn;
    restore?.focus?.();
    prevEngActiveElement = null;
}

engBtn.addEventListener('click', openEng);
engClose.addEventListener('click', closeEng);
engOverlay.addEventListener('pointerdown', (e) => {
    if (e.target === engOverlay) closeEng();
});
engOverlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !isEngOpen) return;
    const focusables = [...engOverlay.querySelectorAll(FOCUSABLE_SELECTOR)]
        .filter(el => el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); }
    else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
});

// ═══════════════════════════════════════════
// 1. RENDERER + SCENE
// ═══════════════════════════════════════════
const scene  = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.5, 2000);
// Resting camera distance. The field of view is vertical, so a tall screen sees a narrower
// slice of the field from the same place: step back until a shape fits across it.
const restingRadius = () => 140 * clamp(0.80 / camera.aspect, 1, 1.75);
camera.position.set(0, 45, 140).setLength(restingRadius());

const shownShift = { x: 0, y: 0 };
function shiftField(x, y) {
    shownShift.x = x;
    shownShift.y = y;
    if (x || y) camera.setViewOffset(innerWidth, innerHeight, x * innerWidth, y * innerHeight, innerWidth, innerHeight);
    else camera.clearViewOffset();
}

let renderer;
try {
    renderer = new THREE.WebGLRenderer({
        antialias: false,
        alpha: false,
        powerPreference: 'high-performance',
        stencil: false,
        depth: false,
        preserveDrawingBuffer: false,
        failIfMajorPerformanceCaveat: false
    });
} catch (error) {
    const banner = document.getElementById('fatal-banner');
    banner.textContent = 'WebGL could not be initialized on this browser/device. Hardware acceleration may be disabled.';
    banner.classList.add('visible');
    throw error;
}
renderer.domElement.className = 'webgl-canvas';
renderer.domElement.setAttribute('aria-label', 'Interactive quantum particle simulation');
renderer.setSize(innerWidth, innerHeight, false);
renderer.setPixelRatio(effectiveDPR());
document.body.appendChild(renderer.domElement);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;
orbit.dampingFactor  = 0.055;
orbit.autoRotate     = !reducedMotionQuery.matches;
orbit.autoRotateSpeed = reducedMotionQuery.matches ? 0 : 0.28;
orbit.minDistance    = 18;
orbit.maxDistance    = 420;
orbit.enablePan      = false;

// ═══════════════════════════════════════════
// 2. POST-PROCESSING PIPELINE
// ═══════════════════════════════════════════
// Particles blend additively in linear light, and dense regions sum to many times
// display white. Half-float targets keep that range, and the final pass maps it to the
// screen by brightness, so a dense region stays coloured instead of clipping to white.
// WebGL2 needs an extension to render to float targets; without one the chain falls
// back to 8-bit and only the brightest regions lose detail.
const gl = renderer.getContext();
// HUD quality readout: "AUTO" while the adaptive loop is steering, or the pinned
// tier name when ?quality= locked it.
const hudModeLabel = () => `${adaptiveQualityLocked ? qualityProfile.tier.toUpperCase() : 'AUTO'} Q${Math.round(Math.min(adaptiveScale, 1) * 100)}`;

const hdrSupported = Boolean(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
const sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: hdrSupported ? THREE.HalfFloatType : THREE.UnsignedByteType,
    depthBuffer: false,
    stencilBuffer: false
});
const composer = new EffectComposer(renderer, sceneTarget);
composer.setPixelRatio(effectiveDPR());
composer.setSize(innerWidth, innerHeight);
const renderPass = new RenderPass(scene, camera);
composer.addPass(renderPass);

const BLOOM_GAIN = 0.42;   // slider units to pass strength, for an HDR source
const bloomPass = createBloomPass(THREE, passes, {
    hdr: hdrSupported,
    threshold: hdrSupported ? 0.9 : 0.6,    // an 8-bit frame stops at 1, which would leave nothing to blur
    strength: INITIAL_BLOOM * BLOOM_GAIN,
    pixelRatio: () => renderer.getPixelRatio()
});
composer.addPass(bloomPass);

const CinematicShader = {
    uniforms: {
        tDiffuse: { value: null },
        uGlow:    { value: null },
        uGlowOn:  { value: 0 },
        uTime:    { value: 0 },
        uCA:      { value: 0.003 },
        uVig:     { value: 0.55 },
        uGrain:   { value: 0.018 },
        uExposure:{ value: 1.0 },
        // Aspect-correction for the chromatic aberration offset, so fringing is
        // radially symmetric instead of stretched horizontally on wide displays.
        uAspect:  { value: new THREE.Vector2(1, 1) }
    },
    vertexShader: CINEMATIC_VERTEX_SHADER,
    fragmentShader: CINEMATIC_FRAGMENT_SHADER
};
// ShaderPass's own ShaderMaterial constructor does NOT forward `glslVersion`
// (it only copies name/defines/uniforms/vertex/fragment), so setting it on a
// plain shader object would silently compile as GLSL ES 1.00 and fail on the
// GLSL3 syntax below. ShaderPass *does* accept a ShaderMaterial instance
// directly, so build the material here with GLSL3 explicitly set.
// GLSL ES 3.0 enables uvec2 / floatBitsToUint for the integer grain hash and
// removes the deprecated texture2D / gl_FragColor built-ins. Safe: the project
// already enforces WebGL2 above, so GLSL3 is always available in this context.
const cinPass = new ShaderPass(new THREE.ShaderMaterial({
    name: 'CinematicShader',
    uniforms: THREE.UniformsUtils.clone(CinematicShader.uniforms),
    vertexShader: CinematicShader.vertexShader,
    fragmentShader: CinematicShader.fragmentShader,
    glslVersion: THREE.GLSL3
}));
composer.addPass(cinPass);
cinPass.uniforms.uGlow.value = bloomPass.texture;
// Keeps the cinematic pass's radial maths aspect-correct.
function updateCinematicAspect(w, h) {
    const a = cinPass.uniforms.uAspect.value;
    if (w >= h) a.set(w / h, 1); else a.set(1, h / w);
}
updateCinematicAspect(innerWidth, innerHeight);

// ═══════════════════════════════════════════
// 3. FULL-GPU PARTICLE SYSTEM
// ═══════════════════════════════════════════
const geo = new THREE.BufferGeometry();

const aIdxArr = new Float32Array(N);
for (let i = 0; i < N; i++) aIdxArr[i] = i / N;

// Adaptive quality lowers the draw range, which draws a *prefix* of the buffer.
// Because every topology maps aIndex monotonically to radius, an ordered buffer made
// quality drops visibly lop off the outer edge of the accretion disk. Shuffling the
// index attribute decorrelates buffer order from spatial position, so reducing the
// draw range thins the field uniformly and is essentially invisible.
// (Fisher-Yates with a fixed seed keeps startup deterministic.)
const shuffleRng = createLcg(0x9e3779b9);
for (let i = N - 1; i > 0; i--) {
    const j = shuffleRng.nextUint() % (i + 1);
    const ti = aIdxArr[i]; aIdxArr[i] = aIdxArr[j]; aIdxArr[j] = ti;
}

// No `position` attribute: the vertex shader computes every position. One float per
// particle is all the CPU ever uploads; every other per-particle random number is an
// integer hash of gl_VertexID. Three.js takes the vertex count from this attribute.
geo.setAttribute('aIndex', new THREE.BufferAttribute(aIdxArr, 1));
geo.setDrawRange(0, Math.max(1, Math.floor(N * qualityProfile.initialParticleFraction)));

const lorenzTexture = new THREE.DataTexture(
    buildLorenzOrbits(), LORENZ_SAMPLES, LORENZ_ORBITS, THREE.RGBAFormat, THREE.FloatType
);
lorenzTexture.needsUpdate = true;

// The ramp on screen, and the two it is blended from while a palette changes.
const ramp = paletteRamp(0);

const partMat = new THREE.ShaderMaterial({
    name: 'ParticleField',
    glslVersion: THREE.GLSL3,
    uniforms: {
        uTime:       { value: 0 },
        uOrbit:      { value: 0 },
        uShapeA:     { value: 0 },
        uShapeB:     { value: 0 },
        uMorph:      { value: 0 },
        uBirth:      { value: 1 },
        uScale:      { value: 18 },
        uJetPower:   { value: 0.85 },
        uChaos:      { value: 0.18 },
        uRamp:       { value: ramp },
        uLorenz:     { value: lorenzTexture },
        uPSize:      { value: 2.25 },
        // Shrinks points as the drawn count grows, so coverage stays constant (see device-profile.js).
        uCoverage:   { value: pointSizeCompensation(geo.drawRange.count) },
        // A point is a square, so the pixels blended grow with the square of the streak.
        uStretch:    { value: ultraLowTier ? 2.1 : lowTier ? 2.7 : 3.2 },
        uPixel:      { value: effectiveDPR() },
        // Drawing-buffer height in device pixels; feeds the perspective point-size term.
        uViewportHeight: { value: Math.max(1, innerHeight * effectiveDPR()) },
        uHandPos:    { value: new THREE.Vector3() },
        uHandInfl:   { value: 0 },
        uAudioBass:  { value: 0 },
        uAudioTreble:{ value: 0 },
        uAudioMid:   { value: 0 },
        uAudioPulse: { value: 0 }
    },
    vertexShader: PARTICLE_VERTEX_SHADER, fragmentShader: PARTICLE_FRAGMENT_SHADER,
    transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending
});
const particles = new THREE.Points(geo, partMat);
// Vertex positions are generated procedurally in the GPU shader, so there is no
// CPU-side position buffer to derive bounds from. Frustum culling must be off or
// Three.js would cull against a nonexistent/degenerate bounding sphere.
particles.frustumCulled = false;
scene.add(particles);

// ── Background starfield ──
const sgeo = new THREE.BufferGeometry();
const spos = new Float32Array(SN*3), scol = new Float32Array(SN*3);
// Star brightness is authored perceptually (sRGB-ish) and converted once to the linear
// light the frame is composed in.
// Seeded like the particles, so every load, saved image and test draws the same sky.
const starRng = createLcg(0x2545f491);
for (let i = 0; i < SN; i++) {
    const r = 420 + starRng.next()*700;
    const th = starRng.next()*Math.PI*2, ph = Math.acos(2*starRng.next()-1);
    spos[i*3]=r*Math.sin(ph)*Math.cos(th); spos[i*3+1]=r*Math.sin(ph)*Math.sin(th); spos[i*3+2]=r*Math.cos(ph);
    const b = 0.15 + starRng.next()*0.85, st = starRng.next();
    let cr, cg, cb;
    if      (st < 0.3)  { cr = b*.6; cg = b*.7;  cb = b; }
    else if (st < 0.55) { cr = b;    cg = b*.85; cb = b*.6; }
    else                { cr = b;    cg = b;     cb = b; }
    scol[i*3] = srgbToLinear(cr); scol[i*3+1] = srgbToLinear(cg); scol[i*3+2] = srgbToLinear(cb);
}
sgeo.setAttribute('position', new THREE.BufferAttribute(spos, 3));
sgeo.setAttribute('color',    new THREE.BufferAttribute(scol, 3));
sgeo.setDrawRange(0, Math.max(1, Math.floor(SN * qualityProfile.initialStarFraction)));
const starMat = new THREE.ShaderMaterial({
    name: 'Starfield',
    glslVersion: THREE.GLSL3,
    uniforms: {
        uTime:  { value: 0 },
        uPixel: { value: effectiveDPR() },
        uHole:  { value: 0 }        // radius of the shadow; 0 when no singularity is shown
    },
    vertexShader: STAR_VERTEX_SHADER, fragmentShader: STAR_FRAGMENT_SHADER,
    transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending
});
const stars = new THREE.Points(sgeo, starMat);
const skyTurn = new THREE.Matrix4();
// The star shell always encloses the camera (orbit maxDistance is 420), so the
// bounding-sphere test can never cull it -- skip the per-frame check entirely.
stars.frustumCulled = false;
scene.add(stars);

// ── Nebula backdrop ──
// Skipped on the minimal tier, where the frame is drawn by the CPU or close to it and a
// full-screen layer costs more than it gives.
const skyGeo = new THREE.BufferGeometry();
skyGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
const skyTarget = new THREE.WebGLRenderTarget(lowTier ? 1024 : 2048, lowTier ? 512 : 1024, {
    depthBuffer: false, stencilBuffer: false, wrapS: THREE.RepeatWrapping
});
const skyMat = new THREE.ShaderMaterial({
    name: 'Nebula',
    glslVersion: THREE.GLSL3,
    uniforms: {
        uSky:   { value: skyTarget.texture },
        uRamp:  { value: ramp },
        uHole:  { value: 0 },
        uLevel: { value: 0.20 },
        uSkyMatrix: { value: new THREE.Matrix3() }
    },
    vertexShader: NEBULA_VERTEX_SHADER, fragmentShader: NEBULA_FRAGMENT_SHADER,
    depthWrite: false, depthTest: false
});
const sky = new THREE.Mesh(skyGeo, skyMat);
sky.frustumCulled = false;
sky.renderOrder = -1;
sky.visible = !ultraLowTier;
scene.add(sky);

/** Paint the panorama. Runs at start-up, and again if the GPU context is lost. */
function bakeSky() {
    if (!sky.visible) return;
    const bakeMat = new THREE.ShaderMaterial({
        name: 'NebulaBake', glslVersion: THREE.GLSL3, depthWrite: false, depthTest: false,
        vertexShader: FULLSCREEN_VERTEX_SHADER, fragmentShader: NEBULA_BAKE_FRAGMENT_SHADER
    });
    const bakeScene = new THREE.Scene();
    const quad = new THREE.Mesh(skyGeo, bakeMat);
    quad.frustumCulled = false;
    bakeScene.add(quad);
    renderer.setRenderTarget(skyTarget);
    renderer.render(bakeScene, camera);
    renderer.setRenderTarget(null);
    bakeMat.dispose();
}
bakeSky();

// ═══════════════════════════════════════════
// 4. SLIDER CONTROLS
// ═══════════════════════════════════════════
// The field is the content, so it still moves under prefers-reduced-motion, but it
// starts at the slowest speed instead of the default one.
const INITIAL_SPEED = reducedMotionQuery.matches ? 0.2 : 0.55;
const uiV = {
    shape:0, scale:18, gravity:1.15, jetPower:0.85, chaos:0.18, speed:INITIAL_SPEED,
    palette:0, psize:2.25, bloom:INITIAL_BLOOM
};
const DEFAULTS = { ...uiV };
const shapeMorph = createShapeMorph();
let paletteTween = null;

function mkSlider(cid, id, label, mn, mx, init) {
    uiV[id] = init;
    const cg  = document.getElementById(cid);
    const lbl = document.createElement('label');
    lbl.htmlFor = id;
    lbl.innerHTML = `<span>${label}</span><span class="val" id="${id}-v">${fmt(init)}</span>`;
    const inp = document.createElement('input');
    inp.type='range'; inp.id=id; inp.min=mn; inp.max=mx;
    inp.step=(mx-mn)/400; inp.value=init;
    inp.addEventListener('input', () => {
        uiV[id] = +inp.value;
        document.getElementById(id+'-v').textContent = fmt(uiV[id]);
        if (id === 'shape') {
            shapeMorph.set(uiV.shape);
            syncPresetBtns(uiV.shape);
        }
    });
    cg.appendChild(lbl); cg.appendChild(inp);
}

function fmt(v) { return v < 10 ? v.toFixed(2) : v.toFixed(1); }

function setSlider(id, val) {
    const el = document.getElementById(id); if (!el) return;
    const v = Math.min(+el.max, Math.max(+el.min, val));
    el.value = v; uiV[id] = v;
    const ve = document.getElementById(id+'-v');
    if (ve) ve.textContent = fmt(v);
    if (id === 'shape') { shapeMorph.set(v); syncPresetBtns(v); }
}

function showPalette(palette) {
    paletteTween = null;
    uiV.palette = palette;
    ramp.set(paletteRamp(palette));
    document.querySelectorAll('.swatch').forEach(sw => {
        const active = +sw.dataset.pal === palette;
        sw.classList.toggle('active', active);
        sw.setAttribute('aria-pressed', String(active));
    });
}

function resetSliders() {
    targetCameraRadius = restingRadius();
    Object.entries(DEFAULTS).forEach(([k,v]) => {
        if (k !== 'palette' && k !== 'shape') setSlider(k, v);
    });
    morphShapeTo(DEFAULTS.shape);
    showPalette(DEFAULTS.palette);
}

// The panel is taller than most windows. A fade at its lower edge says there is more.
const controlsEl = document.getElementById('controls');
function markMoreBelow() {
    controlsEl.classList.toggle('more-below', controlsEl.scrollHeight - controlsEl.clientHeight - controlsEl.scrollTop > 4);
}
controlsEl.addEventListener('scroll', markMoreBelow, { passive: true });
new ResizeObserver(markMoreBelow).observe(controlsEl);

function syncPresetBtns(val) {
    const rv = Math.round(val);
    document.querySelectorAll('.btn-preset').forEach(b => {
        const active = +b.dataset.shape === rv;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
    });
}

mkSlider('cg-shape',   'shape',    'Morph Topology',  0,   5,    0   );
mkSlider('cg-scale',   'scale',    'Event Horizon',   15,  60,   18  );
mkSlider('cg-gravity', 'gravity',  'Spacetime Warp',  0.5, 5,    1.15);
mkSlider('cg-jetpower','jetPower', 'Jet Energy',      0,   3,    0.85);
mkSlider('cg-chaos',   'chaos',    'Curl Chaos',      0,   2,    0.18);
mkSlider('cg-speed',   'speed',    'Time Warp',       0.2, 2.0,  INITIAL_SPEED);
mkSlider('cg-psize',   'psize',    'Particle Scale',  0.4, 2.8,  2.25);
mkSlider('cg-bloom',   'bloom',    'Bloom Intensity', 0.0, 2.5,  INITIAL_BLOOM);

// ── URL hash state ─────────────────────────────────────────────────────────────
// Parsing and validation live in src/state/share-link.js. The address bar is not
// updated as controls move; the hash is only written on demand (copyShareLink).
function applyShareHash() {
    const { sliders, palette, topology } = parseShareHash(location.hash);
    for (const [id, value] of Object.entries(sliders)) setSlider(id, value); // setSlider clamps to [min,max]
    if (palette !== undefined) showPalette(palette);
    // Topology last, deferred: morphShapeTo() is a function declaration further
    // down, but it reads state (shapeTween, SHAPE_INFO) initialised after this call.
    if (topology !== undefined) queueMicrotask(() => morphShapeTo(topology));
}
applyShareHash();
// Opening a shared link in a tab that already shows the site only changes the hash,
// which does not reload the page.
window.addEventListener('hashchange', applyShareHash);

function morphShapeTo(target) {
    target = clamp(target, 0, 5);
    if (reducedMotionQuery.matches) {
        setSlider('shape', target);
        return;
    }
    shapeMorph.go(target, performance.now());
    syncPresetBtns(target);
}
// Runs once a frame: advances a morph and hands its two shapes to the shader.
const shapeInput  = document.getElementById('shape');
const shapeOutput = document.getElementById('shape-v');
function applyShape(u, now) {
    if (shapeMorph.active) {
        shapeMorph.tick(now);
        uiV.shape = shapeMorph.value;
        shapeInput.value = String(uiV.shape);
        shapeOutput.textContent = fmt(uiV.shape);
    }
    u.uShapeA.value = shapeMorph.a;
    u.uShapeB.value = shapeMorph.b;
    u.uMorph.value = shapeMorph.mix;
}

document.querySelectorAll('.btn-preset').forEach(btn => {
    btn.addEventListener('click', () => morphShapeTo(+btn.dataset.shape));
});

document.querySelectorAll('.swatch').forEach(sw => {
    const activateSwatch = () => {
        document.querySelectorAll('.swatch').forEach(s => {
            const active = s === sw;
            s.classList.toggle('active', active);
            s.setAttribute('aria-pressed', String(active));
        });
        const nextPalette = +sw.dataset.pal;
        if (nextPalette === uiV.palette) return;
        uiV.palette = nextPalette;
        if (reducedMotionQuery.matches) {
            paletteTween = null;
            ramp.set(paletteRamp(nextPalette));
        } else {
            // Starts from the colours on screen, so changing your mind mid-fade is seamless.
            paletteTween = { from: ramp.slice(), to: paletteRamp(nextPalette), started: performance.now(), duration: 600 };
        }
    };
    sw.addEventListener('click', activateSwatch);
    sw.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            activateSwatch();
            e.preventDefault();
        }
    });
});

const SHAPE_INFO = [
    ['Singularity Accretion',    'Keplerian disk / bent light / relativistic beaming'],
    ['Quantum Lotus',            'Five whorls / golden-angle phyllotaxis / slow bloom'],
    ['4D Breathing Tesseract',   '32 edges / 24 faces / turning through a fourth axis'],
    ['Clifford Attractor',       'Iterated map / seven steps per particle per frame'],
    ['Hopf Fibration',           'Linked circles of S³ / four nested tori'],
    ['Lorenz Manifold',          'Integrated orbits / σ 10 / ρ 28 / β 8⁄3'],
];
let _infoCache = '';
let _infoFadeTimer = null;
function setInfo(idx) {
    const [title, desc] = SHAPE_INFO[idx];
    const key = title + desc;
    if (key === _infoCache) return;
    _infoCache = key;
    const titleEl = document.getElementById('info-title');
    const descEl  = document.getElementById('info-desc');
    // Fade out, swap text, fade back in; collapses to an instant swap when
    // prefers-reduced-motion is active (transition-duration is .01ms there).
    if (_infoFadeTimer) { clearTimeout(_infoFadeTimer); _infoFadeTimer = null; }
    titleEl.classList.add('info-fading');
    descEl.classList.add('info-fading');
    _infoFadeTimer = setTimeout(() => {
        titleEl.textContent = title;
        descEl.textContent  = desc;
        titleEl.classList.remove('info-fading');
        descEl.classList.remove('info-fading');
        _infoFadeTimer = null;
    }, 140);
}

// ═══════════════════════════════════════════
// 5. MOUSE & TOUCH ATTRACTOR FIELD
// ═══════════════════════════════════════════
const raycaster    = new THREE.Raycaster();
const mouseNDC     = new THREE.Vector2();
const groundPlane  = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
const mouseWorldPos = new THREE.Vector3();
const pointerReticle = document.getElementById('pointer-reticle');
let isMouseActive = false, mouseTimeout = null;
let pendingPointer = null, pointerRaf = 0;

function clearPointerTimeout() {
    if (mouseTimeout) { clearTimeout(mouseTimeout); mouseTimeout = null; }
    if (pointerRaf) { cancelAnimationFrame(pointerRaf); pointerRaf = 0; }
    pendingPointer = null;
}

function showPointerReticle(clientX, clientY) {
    if (!pointerReticle || reducedMotionQuery.matches) return;
    // Independent `translate` property: composited, and does not clobber the
    // `scale` used by the show/hide transition.
    pointerReticle.style.setProperty('--rx', `${clientX}px`);
    pointerReticle.style.setProperty('--ry', `${clientY}px`);
    pointerReticle.classList.add('active');
}
function hidePointerReticle() { pointerReticle?.classList.remove('active'); }

function resolvePointer() {
    pointerRaf = 0;
    if (!pendingPointer || graphicsDisposed) return;
    const { x, y } = pendingPointer;
    pendingPointer = null;
    mouseNDC.x = (x / innerWidth)  *  2 - 1;
    mouseNDC.y = (y / innerHeight) * -2 + 1;
    raycaster.setFromCamera(mouseNDC, camera);
    camera.getWorldDirection(tempDir).negate();
    groundPlane.setFromNormalAndCoplanarPoint(tempDir, orbit.target);
    if (raycaster.ray.intersectPlane(groundPlane, mouseWorldPos)) {
        isMouseActive = true;
        showPointerReticle(x, y);
        if (mouseTimeout) clearTimeout(mouseTimeout);
        mouseTimeout = setTimeout(() => {
            mouseTimeout = null;
            isMouseActive = false;
            hidePointerReticle();
        }, 900);
    }
}

// Pointer events can fire faster than the display refresh (high-polling-rate mice
// deliver 500-1000 moves/sec). Coalescing to one raycast + one style write per frame
// removes that entire class of redundant work.
function handlePointerOrTouch(clientX, clientY) {
    pendingPointer = { x: clientX, y: clientY };
    if (!pointerRaf) pointerRaf = requestAnimationFrame(resolvePointer);
}

function releasePointer() {
    isMouseActive = false;
    clearPointerTimeout();
    hidePointerReticle();
}

// Pointer Events already cover mouse, touch and pen. The previous code also bound
// touchstart/touchmove, so every finger drag ran the raycast twice per frame.
renderer.domElement.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || e.buttons) handlePointerOrTouch(e.clientX, e.clientY);
}, { passive: true });
let pressX = 0, pressY = 0;
renderer.domElement.addEventListener('pointerdown', (e) => {
    pressX = e.clientX; pressY = e.clientY;
    handlePointerOrTouch(e.clientX, e.clientY);
}, { passive: true });
renderer.domElement.addEventListener('wheel', answerIntro, { passive: true });
renderer.domElement.addEventListener('pointerleave', releasePointer, { passive: true });
renderer.domElement.addEventListener('pointercancel', releasePointer, { passive: true });
renderer.domElement.addEventListener('pointerup', (e) => {
    if (Math.hypot(e.clientX - pressX, e.clientY - pressY) > 24) answerIntro();
    if (e.pointerType !== 'mouse') releasePointer();
}, { passive: true });
renderer.domElement.addEventListener('dblclick', () => {
    targetCameraRadius = restingRadius();
    orbit.target.set(0, 0, 0);
});

// ═══════════════════════════════════════════
// 6-7. GESTURE FUSION + TEMPORAL HYSTERESIS
// ═══════════════════════════════════════════
// The classifier (geometry + MediaPipe fusion) and the hysteresis state machine
// are pure modules under src/gesture/. This section only binds them to the DOM.
const gbarEl = document.getElementById('gbar');

// Cache the last written bar width so we do not trigger a style recalc on every
// inference frame for an unchanged value.
let lastBarPct = -1;
function setGestureBar(value) {
    const pct = Math.round(clamp01(value) * 100);
    if (pct === lastBarPct) return;
    lastBarPct = pct;
    gbarEl.style.width = `${pct}%`;
}

const gestureMachine = createGestureStateMachine({ onBar: setGestureBar });
const updateGestureTemporal = gestureMachine.update;
const resetGestureTemporal = gestureMachine.reset;
const {
    GESTURE_ACTIVATE, GESTURE_SWITCH, GESTURE_HOLD,
    GESTURE_MARGIN, GESTURE_IDLE_MARGIN,
    GESTURE_CONFIRM_SEC, GESTURE_RELEASE_SEC
} = GESTURE_THRESHOLDS;

// ═══════════════════════════════════════════
// 8. MEDIAPIPE NEURAL LINK - direct video processing
// ═══════════════════════════════════════════
let cameraStream = null, videoFrameCallbackId = null, neuralBusy = false;
let neuralState = 'off';
let gestureEngine = null;
let neuralSession = 0;
let inferenceErrors = 0;
const handWorldPos  = new THREE.Vector3();
const tempDir       = new THREE.Vector3();
// Reused every frame by the attractor cross-fade; allocating a Vector3 per frame
// would hand the GC ~60 objects/second for no reason.
const attractorTarget = new THREE.Vector3();
let handInfl = 0.0;
let wantAutoRotate = !reducedMotionQuery.matches;
let targetCameraRadius = restingRadius();
// Camera distance at the end of the last rendered frame.
let settledRadius = camera.position.distanceTo(orbit.target);
let isZoomingActive = false;
// Where the hand is on screen, for its cursor. x and y are what the cursor eases towards.
const hand = { seen: false, gesture: null, target: new THREE.Vector2(), x: 0, y: 0 };

const vidEl        = document.getElementById('webcam');
const ocEl         = document.getElementById('oc');
const octx         = ocEl.getContext('2d', { alpha: true, desynchronized: true });
const statusEl     = document.getElementById('nstatus');
const gnameEl      = document.getElementById('gname');
const ringEl       = document.getElementById('gesture-ring');
const cameraBtn    = document.getElementById('camera-toggle');
const backendBadge = document.getElementById('backend-badge');
let prevConfG      = null;
let lastInference  = 0;
let lastMediaPipeTime = 0;
let lastGestureTickMs = 0;

const HAND_CONNECTIONS = [
    [0,1],[1,2],[2,3],[3,4],
    [0,5],[5,6],[6,7],[7,8],
    [5,9],[9,10],[10,11],[11,12],
    [9,13],[13,14],[14,15],[15,16],
    [13,17],[17,18],[18,19],[19,20],[17,0]
];

// #nstatus is role="status" aria-live="polite" and #gname is aria-live="polite".
// Both used to be rewritten on every inference frame (up to 26 Hz), which produced
// a continuous, unusable stream of screen-reader announcements. Writing only on an
// actual change also removes a per-frame style recalc.
let lastStatusText = null, lastStatusColor = null;
const CAMERA_OFF = 'Camera off', SOUND_OFF = 'Sound off';
function setNeuralStatus(text, color = 'var(--text-2)') {
    if (text !== lastStatusText) {
        lastStatusText = text;
        statusEl.textContent = text;
        // Phones leave out what the button already says.
        statusEl.classList.toggle('idle', text === CAMERA_OFF);
    }
    if (color !== lastStatusColor) {
        lastStatusColor = color;
        statusEl.style.color = color;
    }
}

let lastGestureName = null;
function setGestureName(text) {
    if (text === lastGestureName) return;
    lastGestureName = text;
    gnameEl.textContent = text;
}
function setBackendBadge(text) { backendBadge.textContent = text; }
function pulseRing() {
    if (reducedMotionQuery.matches) return;
    ringEl.classList.remove('active');
    void ringEl.offsetWidth;
    ringEl.classList.add('active');
}
function resizeOverlayCanvas() {
    const w = Math.max(1, vidEl.videoWidth || 320);
    const h = Math.max(1, vidEl.videoHeight || 240);
    if (ocEl.width !== w || ocEl.height !== h) { ocEl.width = w; ocEl.height = h; }
}
function drawHand(lm) {
    resizeOverlayCanvas();
    // getContext('2d') can return null if the 2D context is unavailable; skip the
    // overlay draw rather than throwing out of the inference loop.
    if (!octx) return;
    octx.clearRect(0, 0, ocEl.width, ocEl.height);
    if (!lm?.length) return;
    const w = ocEl.width, h = ocEl.height;
    octx.save();
    octx.lineCap = 'round';
    octx.lineJoin = 'round';

    // Batch every bone into one path instead of issuing 21 separate stroke calls.
    octx.strokeStyle = 'rgba(143,203,184,.46)';
    octx.lineWidth = Math.max(1.2, Math.min(w, h) * 0.006);
    octx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
        const p = lm[a], q = lm[b];
        if (!p || !q) continue;
        octx.moveTo(p.x * w, p.y * h);
        octx.lineTo(q.x * w, q.y * h);
    }
    octx.stroke();

    // Same for the 21 joints: one filled path, one stroked path.
    const r = Math.max(1.7, Math.min(w, h) * 0.009);
    octx.beginPath();
    for (const p of lm) {
        if (!p) continue;
        const cx = p.x * w, cy = p.y * h;
        octx.moveTo(cx + r, cy);
        octx.arc(cx, cy, r, 0, Math.PI * 2);
    }
    octx.fillStyle = 'rgba(143,203,184,.30)';
    octx.fill();
    octx.lineWidth = Math.max(0.8, r * 0.38);
    octx.strokeStyle = 'rgba(237,241,238,.90)';
    octx.stroke();
    octx.restore();
}

const pointer = createPointer();
let pictureTakenMs = 0;     // of the last reading, on the clock of performance.now()
const sizeFilter = createHandFilter('size');
const acrossFilter = createHandFilter('across');

// Aspect ratio of the frames MediaPipe is actually analysing. Updated once the
// video reports real dimensions; used to keep hand->screen mapping isotropic.
let gestureFrameAspect = 4 / 3;

// Distance is held by hand size on a log scale: the same push zooms by the same factor
// wherever it starts, near or far.
const NEAREST = 38, FARTHEST = Math.max(255, restingRadius() * 1.5);
const zoomGrip = createGrip({ min: Math.log(NEAREST), max: Math.log(FARTHEST), gain: -1.8, deadZone: 0.05 });
// Half the width of the frame covers the whole range of the slider.
const chaosGrip = createGrip({ min: 0, max: 2, gain: 4, deadZone: 0.025 });

function resetGestureDynamics() {
    sizeFilter.reset(); acrossFilter.reset();
    zoomGrip.release(); chaosGrip.release();
}

const palm = { x: 0, y: 0 };
const fingertip = { x: 0.5, y: 0.5 };
/** The hand is placed by its index fingertip in every gesture, so changing gesture never moves it. */
function readHand(lm, ts) {
    if (lm[8]) pointer.read(1 - lm[8].x, lm[8].y, ts * 0.001, gestureFrameAspect);
    aimHand(performance.now());
}
/** Aim at where the fingertip is by now, not where it was in the last picture. */
function aimHand(nowMs) {
    pointer.at((nowMs - pictureTakenMs) / 1000, fingertip);
    handToScreen(fingertip.x, fingertip.y, gestureFrameAspect, camera.aspect, hand.target);
}
/** Put the field's attractor under the cursor. */
function aimField() {
    raycaster.setFromCamera(hand.target, camera);
    camera.getWorldDirection(tempDir).negate();
    groundPlane.setFromNormalAndCoplanarPoint(tempDir, orbit.target);
    if (!raycaster.ray.intersectPlane(groundPlane, handWorldPos)) {
        handWorldPos.set(hand.target.x, hand.target.y, 0.5).unproject(camera);
    }
}

function applyGesture(g, lm, ts, handScale, dt) {
    if (!lm || !lm.length) return;
    const t = ts * 0.001;
    readHand(lm, ts);
    if (g === 'Pointing_Up') {
        wantAutoRotate = false;
        isZoomingActive = false;
        aimField();
        handInfl = approach(handInfl, 1.0, 0.34, dt);
        return;
    }

    handInfl = approach(handInfl, 0, 0.14, dt);
    if (g === 'Open_Palm') {
        wantAutoRotate = !reducedMotionQuery.matches;
        isZoomingActive = true;
        if (!(handScale > 0)) return;
        const size = sizeFilter.filter(Math.log(handScale), t);
        targetCameraRadius = Math.exp(zoomGrip.move(size, Math.log(targetCameraRadius)));
    } else if (g === 'Victory') {
        wantAutoRotate = !reducedMotionQuery.matches;
        isZoomingActive = false;
        if (!palmCenter(lm, palm)) return;
        const across = acrossFilter.filter(1 - palm.x, t);
        setSlider('chaos', approach(uiV.chaos, chaosGrip.move(across, uiV.chaos), 0.4, dt));
    } else {
        isZoomingActive = false;
    }
}

/** What would help a hand that is seen but not making a gesture. */
function handHint(raised, bounds, handScale) {
    if (raised < RAISED) return 'Raise your hand';
    if (bounds.x < 0.01 || bounds.x + bounds.width > 0.99 || bounds.y < 0.01) return 'Center your hand';
    if (handScale < 0.06) return 'Come closer';
    return null;
}

// Said while the gesture is held, which is when the movement it needs is worth knowing.
const GESTURE_MOVES = Object.freeze({
    Pointing_Up: 'Follows your finger',
    Open_Palm: 'Push or pull to zoom',
    Victory: 'Slide left or right'
});

const NO_SCORES = Object.freeze({ Pointing_Up: 0, Open_Palm: 0, Victory: 0 });
const attention = createAttention();
// A hand that vanishes has usually just moved fast enough to blur, so what it was doing
// stands a little longer than when it is seen to do something else.
const BLUR_GRACE_MS = 250;
const lastScores = { ...NO_SCORES };
let lastSeenMs = -Infinity;
// A hand that is never found is mostly far away or against the light.
const UNFOUND_MS = 6000;
let searchingSinceMs = null;

function handleGestureResult(res, nowMs = performance.now()) {
    if (neuralState !== 'on') return;
    // Real elapsed time between inference frames, used for all easing so that
    // gesture response is identical at 12 Hz and 30 Hz inference.
    const dt = lastGestureTickMs > 0 ? clamp((nowMs - lastGestureTickMs) / 1000, 1 / 120, 0.5) : 1 / 30;
    lastGestureTickMs = nowMs;

    const lm = res.landmarks?.[0] ?? null;
    const world = res.worldLandmarks?.[0];
    drawHand(lm);

    const geom = lm && geometryGestureScores(lm, world, gestureFrameAspect);
    const bounds = handBounds(lm);
    attention.see(geom && { raised: geom.raised, bounds }, nowMs);
    if (geom) {
        Object.assign(lastScores, fuseGestureScores(geom, mediaPipeGestureScores(res.gestures?.[0])));
        lastSeenMs = nowMs;
        pictureTakenMs = res.takenMs ?? nowMs;
        searchingSinceMs = null;
    } else searchingSinceMs ??= nowMs;
    // Only for a gesture already confirmed: one stray frame must not confirm one.
    const scores = geom || (prevConfG && nowMs - lastSeenMs <= BLUR_GRACE_MS) ? lastScores : NO_SCORES;
    const { gesture, bestName, bestScore } = updateGestureTemporal(scores, nowMs);

    if (gesture) {
        wakeWhilePaused();
        if (gesture !== prevConfG) {
            // Before the first apply, so a new gesture takes hold where the hand is now.
            resetGestureDynamics();
            pulseRing();
            setGestureName(GESTURE_LABELS[gesture]);
            setNeuralStatus(GESTURE_MOVES[gesture], 'var(--accent)');
        }
        // No landmarks: the hand was lost for a moment. Everything stays as it was until
        // the gesture itself lets go.
        if (lm) applyGesture(gesture, lm, res.timestamp, geom.handScale, dt);
    } else {
        if (prevConfG) resetGestureDynamics();
        if (lm) {
            const hint = handHint(geom.raised, bounds, geom.handScale);
            setGestureName(bestScore > 0.42 ? `${GESTURE_LABELS[bestName]} ${Math.round(bestScore * 100)}%` : 'HAND DETECTED');
            setNeuralStatus(hint || 'Point, palm or V', hint ? 'var(--warning)' : 'var(--accent)');
            readHand(lm, res.timestamp);
        } else {
            setGestureName('NO HAND');
            setNeuralStatus(nowMs - searchingSinceMs < UNFOUND_MS ? 'Show your hand' : 'Come closer or add light', 'var(--warning)');
        }
        wantAutoRotate = !reducedMotionQuery.matches;
        isZoomingActive = false;
        handInfl = approach(handInfl, 0, lm ? 0.10 : 0.18, dt);
        if (handInfl < 0.002) handInfl = 0;
    }
    prevConfG = gesture;
    showHand(Boolean(gesture || (geom && geom.raised >= RAISED)), gesture);
}

// ── Where the hand is, on the picture itself ───────────────────────────────────
const handCursorEl = document.getElementById('hand-cursor');
const handCursorLabel = document.getElementById('hand-cursor-label');
const handGuideItems = [...document.querySelectorAll('#hand-guide [data-gesture]')];

function showHand(seen, gesture) {
    if (seen && !hand.seen) { hand.x = hand.target.x; hand.y = hand.target.y; }
    if (seen !== hand.seen) handCursorEl.classList.toggle('active', seen);
    if (gesture !== hand.gesture) {
        handCursorEl.dataset.gesture = gesture || '';
        for (const item of handGuideItems) item.classList.toggle('active', item.dataset.gesture === gesture);
    }
    hand.seen = seen;
    hand.gesture = gesture;
}

let handLabelText = '';
/** Once per drawn frame, so the hand moves between readings of the camera too. */
function moveHandCursor(now, dt) {
    if (!hand.seen) return;
    aimHand(now);
    if (hand.gesture === 'Pointing_Up') aimField();
    const ease = 1 - Math.exp(-dt / 0.03);
    hand.x += (hand.target.x - hand.x) * ease;
    hand.y += (hand.target.y - hand.y) * ease;
    const text = hand.gesture === 'Open_Palm' ? `Zoom ${(restingRadius() / targetCameraRadius).toFixed(1)}x`
        : hand.gesture === 'Victory' ? `Turbulence ${Math.round(uiV.chaos * 50)}%`
        : '';
    if (text !== handLabelText) handCursorLabel.textContent = handLabelText = text;
    // At the edges the ring and its label stay whole.
    const marginX = text ? 66 : 24, marginBottom = text ? 48 : 24;
    const x = clamp((hand.x + 1) / 2 * innerWidth, marginX, innerWidth - marginX);
    const y = clamp((1 - hand.y) / 2 * innerHeight, 24, innerHeight - marginBottom);
    handCursorEl.style.translate = `${x.toFixed(1)}px ${y.toFixed(1)}px`;
}

async function initializeGestureBackend() {
    const engine = await createGestureEngine({
        delegates: qualityProfile.visionDelegates,
        onStatus: (text) => setNeuralStatus(text, 'var(--warning)'),
        onChange: showEngine
    });
    inferenceErrors = 0;
    return engine;
}
function showEngine(engine) { setBackendBadge(`on device, ${engine.delegate}`); }

function disposeGestureBackend() {
    gestureEngine?.close();
    gestureEngine = null;
    setBackendBadge('camera off');
}

/**
 * Produce a strictly increasing timestamp for recognizeForVideo().
 *
 * MediaPipe requires monotonic timestamps. `metadata.mediaTime` is seconds since
 * the start of the track while `performance.now()` is milliseconds since page load,
 * so mixing them (which happened whenever the rAF fallback ran, or a stream
 * restarted and mediaTime reset toward zero) permanently pinned the clock to
 * +0.01ms steps and silently destroyed MediaPipe's internal tracking heuristics.
 *
 * We therefore rebase mediaTime onto the performance clock and stay on one timeline.
 */
let mediaTimeOrigin = null;
function nextMediaPipeTimestamp(metadata) {
    let ts;
    if (Number.isFinite(metadata?.mediaTime)) {
        const raw = metadata.mediaTime * 1000;
        if (mediaTimeOrigin === null || raw < mediaTimeOrigin.raw) {
            mediaTimeOrigin = { raw, base: Math.max(lastMediaPipeTime, performance.now()) };
        }
        ts = mediaTimeOrigin.base + (raw - mediaTimeOrigin.raw);
    } else {
        ts = performance.now();
    }
    if (!(ts > lastMediaPipeTime)) ts = lastMediaPipeTime + 1;
    lastMediaPipeTime = ts;
    return ts;
}

// Readings per second. A camera delivers 30 frames; asking for 24 of them gets every
// second one. With nobody in view there is nothing to be quick about, and looking for a
// hand is the expensive part. On the page itself a reading holds up the picture.
const SEARCH_AFTER_MS = 2500;
function readingsPerSecond(now) {
    if (gestureEngine.place === 'page') return isMobile ? 10 : 15;
    return now - lastSeenMs > SEARCH_AFTER_MS ? Math.min(15, qualityProfile.inferenceFpsCap) : qualityProfile.inferenceFpsCap;
}

// A camera frame that arrived while the last was still being read. Reading it as soon as
// the engine is free, rather than waiting for the one after, saves half a frame each time.
let frameWaiting = null;

async function submitGestureFrame(callbackNow, metadata) {
    if (neuralState !== 'on' || document.hidden || vidEl.readyState < 2) return;
    const engine = gestureEngine;
    if (!engine) return;
    if (engine.busy) { frameWaiting = metadata; return; }
    frameWaiting = null;
    // A few ms of grace: camera frames do not arrive exactly on time.
    if (callbackNow - lastInference < 1000 / readingsPerSecond(callbackNow) - 6) return;
    lastInference = callbackNow;

    // Keep the landmark->screen mapping isotropic even if the camera renegotiates
    // its resolution mid-session.
    if (vidEl.videoWidth > 0 && vidEl.videoHeight > 0) {
        gestureFrameAspect = vidEl.videoWidth / vidEl.videoHeight;
    }

    const timestamp = nextMediaPipeTimestamp(metadata);
    try {
        const result = await engine.recognize(vidEl, timestamp, attention.covered);
        if (engine !== gestureEngine) return;
        inferenceErrors = 0;
        if (engine.place === 'page' && result.ms > 48) adaptiveQualityHint('inference-slow');
        handleGestureResult({ ...result, timestamp, takenMs: callbackNow });
    } catch (error) {
        // Closed, or moved from CPU to GPU, while this frame was being read.
        if (engine !== gestureEngine || error?.name === 'AbortError') return;
        inferenceErrors++;
        console.warn('[NeuralLink] gesture inference error', error);
        setNeuralStatus(
            inferenceErrors >= 3 ? 'Gesture engine error. Toggle camera to retry.' : 'Recovering gesture inference',
            'var(--danger)'
        );
    }
    if (frameWaiting) void submitGestureFrame(performance.now(), frameWaiting);
}

// Tracks which scheduling API owns `videoFrameCallbackId`. Previously the canceller
// chose its API by feature-detecting cancelVideoFrameCallback rather than by which
// API actually scheduled the callback -- correct only by coincidence.
let usingVideoFrameCallback = false;

function scheduleVideoInference() {
    if (neuralState !== 'on' || document.hidden || videoFrameCallbackId != null) return;
    if (typeof vidEl.requestVideoFrameCallback === 'function') {
        usingVideoFrameCallback = true;
        videoFrameCallbackId = vidEl.requestVideoFrameCallback((now, metadata) => {
            videoFrameCallbackId = null;
            void submitGestureFrame(now, metadata);
            scheduleVideoInference();
        });
    } else {
        usingVideoFrameCallback = false;
        videoFrameCallbackId = requestAnimationFrame((now) => {
            videoFrameCallbackId = null;
            void submitGestureFrame(now, null);
            scheduleVideoInference();
        });
    }
}

function cancelVideoInference() {
    if (videoFrameCallbackId == null) return;
    // Cancel via the API that actually scheduled the callback, not via feature
    // detection -- the two only happened to agree because rVFC and its canceller
    // always ship together.
    if (usingVideoFrameCallback) vidEl.cancelVideoFrameCallback?.(videoFrameCallbackId);
    else cancelAnimationFrame(videoFrameCallbackId);
    videoFrameCallbackId = null;
}

async function enableNeuralLink() {
    if (neuralBusy || neuralState === 'on' || neuralState === 'starting') return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setNeuralStatus('Camera requires HTTPS or localhost', 'var(--danger)');
        return;
    }

    neuralBusy = true;
    neuralState = 'starting';
    cameraBtn.disabled = true;
    cameraBtn.textContent = 'Starting camera…';
    const session = ++neuralSession;
    try {
        // Ask for camera permission first. This prevents downloading the ML stack
        // when the visitor chooses not to grant camera access.
        setNeuralStatus('Requesting camera permission', 'var(--warning)');
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
                facingMode: 'user',
                width: { ideal: isMobile ? 480 : 640 },
                height: { ideal: isMobile ? 360 : 480 },
                frameRate: { ideal: 30, max: 30 }
            }
        });
        // Use a local `stream` and only publish it after the session check: the old
        // code wrote straight to the module-level `cameraStream`, so a stale session
        // stopping "its" tracks clobbered the reference a newer session had already
        // started using.
        if (session !== neuralSession) { stream.getTracks().forEach(t => t.stop()); return; }
        cameraStream = stream;

        for (const track of cameraStream.getVideoTracks()) {
            track.addEventListener('ended', () => {
                if (neuralState !== 'off') {
                    stopCameraTracks({ disposeBackend: true });
                    setNeuralStatus('Camera ended. Mouse and touch ready.');
                }
            }, { once: true });
        }

        vidEl.srcObject = cameraStream;
        await vidEl.play();
        resizeOverlayCanvas();
        setNeuralStatus('Camera ready · loading gesture engine', 'var(--warning)');

        // Heavy MediaPipe/WASM/model loading begins only after permission succeeds.
        const engine = await initializeGestureBackend();
        if (session !== neuralSession) { engine.close(); return; }
        gestureEngine = engine;
        showEngine(engine);

        neuralState = 'on';
        document.body.classList.add('hand-tracking');
        cameraBtn.textContent = 'Disable camera';
        cameraBtn.classList.add('is-on');
        cameraBtn.setAttribute('aria-pressed', 'true');
        resetGestureTemporal();
        resetGestureDynamics();
        attention.reset();
        lastInference = 0;
        lastMediaPipeTime = 0;
        mediaTimeOrigin = null;
        lastGestureTickMs = 0;
        setNeuralStatus('Hand tracking active', 'var(--accent)');
        scheduleVideoInference();
    } catch (error) {
        // Stopped on purpose while starting (tab hidden, camera unplugged): whoever
        // stopped it has already set the status, and the abort is not a failure.
        if (session !== neuralSession) return;
        console.warn('[NeuralLink]', error);
        const name = error?.name || '';
        let message = 'Camera or gesture engine unavailable. Mouse and touch ready.';
        if (!window.isSecureContext) message = 'Camera requires HTTPS or localhost.';
        else if (name === 'NotAllowedError' || name === 'SecurityError') message = 'Camera is blocked. Allow it in the browser\'s site settings.';
        else if (name === 'NotFoundError') message = 'No camera was found. Mouse and touch ready.';
        else if (name === 'NotReadableError') message = 'Camera is busy in another app or tab.';
        else if (name === 'OverconstrainedError') message = 'Camera constraints are unsupported on this device.';
        else if (name === 'AbortError') message = 'Camera start was interrupted. Try again.';
        else if (name === 'TimeoutError') message = 'Gesture model network request timed out. Try again.';
        setNeuralStatus(message, 'var(--danger)');
        stopCameraTracks({ disposeBackend: true });
    } finally {
        neuralBusy = false;
        cameraBtn.disabled = false;
        if (neuralState !== 'on') cameraBtn.textContent = 'Enable camera';
        resumeSuspendedInputs();
    }
}

function stopCameraTracks({ disposeBackend = true } = {}) {
    ++neuralSession;
    cancelVideoInference();
    cameraStream?.getTracks().forEach(track => track.stop());
    cameraStream = null;
    try { vidEl.pause(); } catch (_) {}
    vidEl.srcObject = null;
    neuralState = 'off';
    document.body.classList.remove('hand-tracking');
    showHand(false, null);
    cameraBtn.textContent = 'Enable camera';
    cameraBtn.classList.remove('is-on');
    cameraBtn.setAttribute('aria-pressed', 'false');
    setGestureName('No gesture');
    setBackendBadge('camera off');
    drawHand(null);
    resetGestureTemporal();
    handInfl = 0;
    isZoomingActive = false;
    wantAutoRotate = !reducedMotionQuery.matches;
    resetGestureDynamics();
    attention.reset();
    lastSeenMs = -Infinity;
    searchingSinceMs = null;
    inferenceErrors = 0;
    prevConfG = null;
    lastGestureTickMs = 0;
    lastMediaPipeTime = 0;
    mediaTimeOrigin = null;
    lastInference = 0;
    if (disposeBackend) disposeGestureBackend();
}

function disableNeuralLink() {
    stopCameraTracks({ disposeBackend: true });
    setNeuralStatus(CAMERA_OFF);
}

cameraBtn.addEventListener('click', () => {
    dismissIntro();
    if (neuralState === 'on') disableNeuralLink();
    else void enableNeuralLink();
});

window.addEventListener('offline', () => {
    if (neuralState === 'starting') setNeuralStatus('Offline. Camera preview can run, but the gesture model may need network access.', 'var(--warning)');
});
window.addEventListener('online', () => {
    if (neuralState === 'off') setNeuralStatus(CAMERA_OFF);
});

// ═══════════════════════════════════════════
// 8B. WEB AUDIO REACTIVITY - third input modality
// ═══════════════════════════════════════════
// Mirrors the camera pipeline's lifecycle (session counter guarding against a
// stale enable/disable race, explicit permission gate, named-error messaging)
// but drives GPU uniforms instead of gesture state: bass swells the field,
// treble sharpens curl turbulence, and an onset detector fires a decaying
// "pulse" impulse on transients, so the particle field visibly breathes with
// whatever is playing in the room.
const audioBtn = document.getElementById('audio-toggle');
const audioStatusEl = document.getElementById('astatus');
const abarEl = document.getElementById('abar');

let audioCtx = null, audioStream = null, audioAnalyser = null, audioBusy = false;
let audioState = 'off';
let audioSession = 0;
let audioFreqData = null;
// Four-band bin boundaries (computed once at stream open, fixed for the lifetime
// of an AudioContext with a given fftSize and sampleRate).
let audioSubBassBinEnd = 0, audioMidBassBinEnd = 0, audioMidBinEnd = 0, audioTrebleBinEnd = 0;
// Per-frame smoothed outputs for each band.
let audioBassSmooth = 0, audioMidBassSmooth = 0, audioMidSmooth = 0, audioTrebleSmooth = 0;
let audioPulse = 0, audioBassAvg = 0;
let audioPulseCooldownUntil = 0;
// Reused output objects for the pure helpers below, so the hot per-frame path
// (updateAudioReactivity, called from animate()) allocates nothing -- the same
// out-parameter idiom handToNDC() uses for the gesture raycast.
const audioBandsOut = { bassRaw: 0, subBassRaw: 0, midBassRaw: 0, midRaw: 0, trebleRaw: 0 };
const audioOnsetOut = { bassAvg: 0, pulse: 0, cooldownUntil: 0 };

// Band splitting and onset detection are pure maths in src/audio/dsp.js.

function setAudioStatus(text, color = 'var(--text-3)') {
    audioStatusEl.textContent = text;
    audioStatusEl.classList.toggle('idle', text === SOUND_OFF);
    audioStatusEl.style.color = color;
}

function disposeAudioBackend() {
    try { audioAnalyser?.disconnect(); } catch (_) {}
    audioAnalyser = null;
    audioFreqData = null;
    if (audioCtx) {
        const ctx = audioCtx;
        audioCtx = null;
        void ctx.close().catch(() => {});
    }
}

function stopAudioTracks() {
    ++audioSession;
    audioStream?.getTracks().forEach(track => track.stop());
    audioStream = null;
    disposeAudioBackend();
    audioState = 'off';
    audioBtn.textContent = 'Enable microphone';
    audioBtn.classList.remove('is-on');
    audioBtn.setAttribute('aria-pressed', 'false');
    audioBassSmooth = 0; audioMidBassSmooth = 0; audioMidSmooth = 0;
    audioTrebleSmooth = 0; audioPulse = 0; audioBassAvg = 0;
    setAudioBar(0);
}

function disableAudioReactivity() {
    stopAudioTracks();
    setAudioStatus(SOUND_OFF);
}

async function enableAudioReactivity() {
    if (audioBusy || audioState === 'on' || audioState === 'starting') return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setAudioStatus('Microphone requires HTTPS or localhost', 'var(--danger)');
        return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
        setAudioStatus('Web Audio is unsupported in this browser', 'var(--danger)');
        return;
    }

    audioBusy = true;
    audioState = 'starting';
    audioBtn.disabled = true;
    audioBtn.textContent = 'Starting microphone…';
    const session = ++audioSession;
    try {
        setAudioStatus('Requesting microphone permission', 'var(--warning)');
        const stream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        });
        // Everything below is built into locals and only published to module state
        // in one step after the final session check. Writing `audioCtx` before the
        // `await ctx.resume()` would mean a superseded session's cleanup could close
        // the AudioContext a *newer* session had already started using -- the same
        // stale-reference class of bug the camera pipeline guards against.
        if (session !== audioSession) { stream.getTracks().forEach(t => t.stop()); return; }

        const ctx = new Ctx();
        const abandon = () => {
            stream.getTracks().forEach(t => t.stop());
            void ctx.close().catch(() => {});
        };
        if (ctx.state === 'suspended') await ctx.resume();
        if (session !== audioSession) { abandon(); return; }

        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        // Smoothing is done in updateAudioReactivity() with a frame-rate independent
        // approach(), matching the gesture EMA -- so this is left raw per-frame.
        analyser.smoothingTimeConstant = 0;
        source.connect(analyser);
        const freqData = new Uint8Array(analyser.frequencyBinCount);

        // Bin index <-> Hz is fixed for the lifetime of this analyser (fftSize and
        // sampleRate do not change), so the band boundaries are computed once here
        // rather than every frame.
        const bins = computeAudioBandBins(ctx.sampleRate, analyser.fftSize, freqData.length);

        if (session !== audioSession) { abandon(); return; }

        // Publish.
        audioStream = stream;
        audioCtx = ctx;
        audioAnalyser = analyser;
        audioFreqData = freqData;
        audioSubBassBinEnd = bins.subBassBinEnd;
        audioMidBassBinEnd = bins.midBassBinEnd;
        audioMidBinEnd     = bins.midBinEnd;
        audioTrebleBinEnd  = bins.trebleBinEnd;

        for (const track of audioStream.getAudioTracks()) {
            track.addEventListener('ended', () => {
                if (audioState !== 'off') {
                    stopAudioTracks();
                    setAudioStatus('Microphone ended. Field responds to touch and vision only.');
                }
            }, { once: true });
        }

        audioState = 'on';
        audioBtn.textContent = 'Disable microphone';
        audioBtn.classList.add('is-on');
        audioBtn.setAttribute('aria-pressed', 'true');
        setAudioStatus('Listening · 4 bands drive the field', 'var(--accent)');
    } catch (error) {
        console.warn('[AudioReactivity]', error);
        // A superseded session must not report its failure over a newer session's
        // state, nor tear down the device that newer session just acquired.
        if (session !== audioSession) return;
        const name = error?.name || '';
        let message = 'Microphone unavailable. Field responds to touch and vision only.';
        if (!window.isSecureContext) message = 'Microphone requires HTTPS or localhost.';
        else if (name === 'NotAllowedError' || name === 'SecurityError') message = 'Microphone is blocked. Allow it in the browser\'s site settings.';
        else if (name === 'NotFoundError') message = 'No microphone was found.';
        else if (name === 'NotReadableError') message = 'Microphone is busy in another app or tab.';
        setAudioStatus(message, 'var(--danger)');
        stopAudioTracks();
    } finally {
        audioBusy = false;
        audioBtn.disabled = false;
        if (audioState !== 'on') audioBtn.textContent = 'Enable microphone';
        resumeSuspendedInputs();
    }
}

// Zero-GC per-frame update: getByteFrequencyData() fills the pre-allocated
// audioFreqData array in place, and the band sums are plain loops over it.
function updateAudioReactivity(dt) {
    if (audioState !== 'on' || !audioAnalyser) {
        // Decay all bands toward zero so the GPU uniforms tail off after the mic
        // is disabled rather than snapping to black.
        audioBassSmooth    = approach(audioBassSmooth,    0, 0.08, dt);
        audioMidBassSmooth = approach(audioMidBassSmooth, 0, 0.08, dt);
        audioMidSmooth     = approach(audioMidSmooth,     0, 0.08, dt);
        audioTrebleSmooth  = approach(audioTrebleSmooth,  0, 0.08, dt);
        audioPulse         = approach(audioPulse,         0, 0.3,  dt);
        return;
    }
    audioAnalyser.getByteFrequencyData(audioFreqData);
    computeAudioBands(audioFreqData, audioSubBassBinEnd, audioMidBassBinEnd, audioMidBinEnd, audioTrebleBinEnd, audioBandsOut);
    const { bassRaw, midBassRaw, midRaw, trebleRaw } = audioBandsOut;

    // Asymmetric attack/release envelope per band. Low bands get a faster attack
    // so kick drums feel immediate; treble gets a slower release for shimmer.
    audioBassSmooth    = approach(audioBassSmooth,    bassRaw,    bassRaw    > audioBassSmooth    ? 0.55 : 0.10, dt);
    audioMidBassSmooth = approach(audioMidBassSmooth, midBassRaw, midBassRaw > audioMidBassSmooth ? 0.45 : 0.11, dt);
    audioMidSmooth     = approach(audioMidSmooth,     midRaw,     midRaw     > audioMidSmooth     ? 0.40 : 0.10, dt);
    audioTrebleSmooth  = approach(audioTrebleSmooth,  trebleRaw,  trebleRaw  > audioTrebleSmooth  ? 0.38 : 0.09, dt);

    detectAudioOnset(bassRaw, audioBassAvg, audioPulse, audioPulseCooldownUntil, performance.now(), dt, audioOnsetOut);
    audioBassAvg = audioOnsetOut.bassAvg;
    audioPulse = audioOnsetOut.pulse;
    audioPulseCooldownUntil = audioOnsetOut.cooldownUntil;

    // Level meter: blend all four bands for a responsive, full-spectrum indicator.
    // Written only when the rounded percentage changes: this runs every frame, and an
    // unconditional style write forces a style recalc at display refresh rate.
    setAudioBar(audioBassSmooth * 0.35 + audioMidBassSmooth * 0.25 + audioMidSmooth * 0.20 + audioTrebleSmooth * 0.20);
}

let lastAudioBarPct = -1;
function setAudioBar(level) {
    const pct = Math.round(clamp01(level) * 100);
    if (pct === lastAudioBarPct || !abarEl) return;
    lastAudioBarPct = pct;
    abarEl.style.width = `${pct}%`;
}

audioBtn.addEventListener('click', () => audioState === 'on' ? disableAudioReactivity() : void enableAudioReactivity());

// ═══════════════════════════════════════════
// 9. PRESENTATION + KEYBOARD SHORTCUTS
// ═══════════════════════════════════════════
const focusBtn = document.getElementById('focus-btn');
const focusExitBtn = document.getElementById('focus-exit');
let focusMode = false;

function setFocusMode(next) {
    const value = Boolean(next);
    if (value === focusMode) return;
    // Entering focus mode hides #bottom-hud, which may currently hold focus; without
    // an explicit move, focus silently falls back to <body> and keyboard position is
    // lost. Hand it to the exit affordance (and back again on the way out).
    const hadFocusInChrome = document.activeElement instanceof HTMLElement
        && document.activeElement !== document.body;
    focusMode = value;
    document.body.classList.toggle('focus-mode', focusMode);
    focusBtn?.setAttribute('aria-pressed', String(focusMode));
    focusExitBtn?.setAttribute('aria-pressed', String(focusMode));
    if (focusMode) { closeGuide(); closeEng(); }
    if (!hadFocusInChrome) return;
    if (focusMode) focusExitBtn?.focus();
    else focusBtn?.focus();
}
focusBtn?.addEventListener('click', () => setFocusMode(!focusMode));
focusExitBtn?.addEventListener('click', () => setFocusMode(false));

let userPaused = false;

// ═══════════════════════════════════════════
// STAGE: the interface waits for the opening, and steps back when nobody is using it
// ═══════════════════════════════════════════
const stage = createStage({ opening: !reducedMotionQuery.matches, idle: !reducedMotionQuery.matches });
let shownStage = null;
function showStage(phase) {
    if (phase === shownStage) return;
    shownStage = phase;
    document.body.dataset.stage = phase;    // styles.css does the rest
}
showStage(stage.phase);

let lastPointerX = -1, lastPointerY = -1, lastPointerIsMouse = matchMedia('(hover: hover)').matches;
function panelsInUse() {
    if (isGuideOpen || isEngOpen || introVisible || statsMode || userPaused || controlsOpenOnMobile()) return true;
    if (lastPointerIsMouse && document.querySelector(':is(#info, #controls, #nui, #bottom-hud):hover')) return true;
    return Boolean(document.querySelector(':is(#ui, #nui, #bottom-hud) :focus-visible'));
}
function onStageInput(e) {
    if (e.type === 'pointermove' || e.type === 'pointerdown') {
        // Browsers also send a move when something changes under a mouse that lies still.
        if (e.type === 'pointermove' && e.clientX === lastPointerX && e.clientY === lastPointerY) return;
        lastPointerX = e.clientX; lastPointerY = e.clientY;
        lastPointerIsMouse = e.pointerType === 'mouse';
        document.body.classList.toggle('touching', !lastPointerIsMouse);
    }
    showStage(stage.input(performance.now(), e.type !== 'pointermove'));
}
for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'focusin']) {
    window.addEventListener(type, onStageInput, { capture: true, passive: true });
}
document.body.classList.toggle('touching', !lastPointerIsMouse);
let contextPaused = false;
const pauseBtn = document.getElementById('pause-btn');

// While paused, keep drawing for a moment after each interaction (see animate()).
const PAUSED_AWAKE_MS = 1000;
let pausedAwakeUntil = 0;
function wakeWhilePaused() {
    if (userPaused) pausedAwakeUntil = performance.now() + PAUSED_AWAKE_MS;
}
for (const type of ['input', 'click', 'keydown', 'pointerdown', 'pointermove', 'wheel']) {
    document.addEventListener(type, wakeWhilePaused, { capture: true, passive: true });
}

function setPaused(next) {
    const value = Boolean(next);
    if (value === userPaused) return;
    userPaused = value;
    resetPerformanceClocks();
    fpsEl.textContent = userPaused ? 'FPS: PAUSED' : 'FPS: --';
    lastFpsShown = -1;
    pauseBtn.textContent = userPaused ? 'Resume' : 'Pause';
    document.body.classList.toggle('is-paused', userPaused);
}

pauseBtn.addEventListener('click', () => setPaused(!userPaused));
document.getElementById('share-btn').addEventListener('click', () => void copyShareLink());
document.getElementById('snapshot-btn').addEventListener('click', saveSnapshot);
document.getElementById('reset-btn').addEventListener('click', resetSliders);

// Short confirmations. Shown outside the panels so they also appear in focus mode.
const toastEl = document.getElementById('toast');
let toastTimer = null;
function showToast(text) {
    clearTimeout(toastTimer);
    toastEl.textContent = text;
    toastEl.classList.add('visible');
    toastTimer = setTimeout(() => {
        toastEl.classList.remove('visible');
        // Cleared so that repeating the same message is announced again.
        toastTimer = setTimeout(() => { toastEl.textContent = ''; }, 300);
    }, 2600);
}

async function copyShareLink() {
    const hash = `#${serializeShareState(uiV)}`;
    try {
        await navigator.clipboard.writeText(`${location.origin}${location.pathname}${hash}`);
        showToast('Link copied');
    } catch (_) {
        // No clipboard access (permission denied, an in-app browser). Leave the link
        // somewhere it can still be copied from. replaceState fires no hashchange.
        history.replaceState(null, '', hash);
        showToast('Copying is blocked here. The link is in the address bar.');
    }
}

// Saves what is on screen, at up to twice its size. This renders through the live
// composer: the old version built a second WebGL context per picture, which skipped
// bloom and drew points at half size, and because browsers evict the oldest of 16
// contexts, the 16th picture destroyed the field itself.
const SNAPSHOT_MAX_PIXELS = 3840 * 2160;
function saveSnapshot() {
    if (graphicsDisposed || contextPaused) return;
    const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
    setRenderRatio(Math.min(
        Math.max(effectiveDPR(), 2),
        Math.sqrt(SNAPSHOT_MAX_PIXELS / (w * h)),
        renderer.capabilities.maxTextureSize / Math.max(w, h)
    ));
    // The picture has no panel in it, so the field belongs in the middle.
    const { x, y } = shownShift;
    shiftField(0, 0);
    composer.render(0);
    // toBlob() copies the pixels before it returns, and the drawing buffer is intact
    // until this task ends, so preserveDrawingBuffer is not needed.
    renderer.domElement.toBlob((blob) => {
        if (!blob) { showToast('The image could not be saved'); return; }
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `quantum-singularity-${Date.now()}.png`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        showToast('Image saved');
    }, 'image/png');
    shiftField(x, y);
    setRenderRatio(effectiveDPR());
    composer.render(0);
    // The pause this caused says nothing about the device's frame rate.
    resetPerformanceClocks();
}

window.addEventListener('keydown', (e) => {
    // Never hijack browser or OS shortcuts. Without this guard Ctrl+R silently
    // reset every slider, Cmd+F toggled focus mode, and Ctrl+H opened the guide.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Holding a key must not flip state dozens of times per second.
    if (e.repeat) return;

    const target = e.target;
    // Sliders are inputs but take no text, and they keep focus after a drag: counting
    // them as text entry switched every shortcut off as soon as one had been touched.
    const isTextEntry = target instanceof HTMLElement && (
        target.matches('input:not([type=button]):not([type=checkbox]):not([type=range]), select, textarea, [contenteditable="true"]')
    );
    if (isTextEntry && e.key !== 'Escape') return;

    // Space and Enter are the native activation keys for a focused control; let the
    // browser handle them there. Every other shortcut stays available even when a
    // button holds focus -- previously clicking any button disabled the entire
    // shortcut set until the user clicked elsewhere.
    const key = e.key.toLowerCase();
    const onButton = target instanceof HTMLElement && target.matches('button, [role=button]');
    if (onButton && (key === ' ' || key === 'enter')) return;

    if (key >= '1' && key <= '6') answerIntro();
    switch (key) {
        case 'h':      isGuideOpen ? closeGuide() : openGuide(); e.preventDefault(); break;
        case 'b':      isEngOpen ? closeEng() : openEng(); e.preventDefault(); break;
        case 'r':      resetSliders(); e.preventDefault(); break;
        case 'f':      setFocusMode(!focusMode); e.preventDefault(); break;
        case 'p':      setStatsMode(!statsMode); e.preventDefault(); break;
        case '1':      morphShapeTo(0); e.preventDefault(); break;
        case '2':      morphShapeTo(1); e.preventDefault(); break;
        case '3':      morphShapeTo(2); e.preventDefault(); break;
        case '4':      morphShapeTo(3); e.preventDefault(); break;
        case '5':      morphShapeTo(4); e.preventDefault(); break;
        case '6':      morphShapeTo(5); e.preventDefault(); break;
        case 'c':      void copyShareLink(); e.preventDefault(); break;
        case 's':      saveSnapshot(); e.preventDefault(); break;
        case ' ':      setPaused(!userPaused); e.preventDefault(); break;
        case 'escape':
            if (isGuideOpen) closeGuide();
            else if (isEngOpen) closeEng();
            else if (introVisible) dismissIntro();
            else if (controlsOpenOnMobile()) closeMobileControls();
            else if (focusMode) setFocusMode(false);
            break;
    }
});

// ═══════════════════════════════════════════
// 10. ANIMATION LOOP + ADAPTIVE RENDER SCALE
// ═══════════════════════════════════════════
const fpsEl        = document.getElementById('hud-fps');
const hudMode      = document.getElementById('hud-mode');
const hudParticles = document.getElementById('hud-particles');

// Wraps EXT_disjoint_timer_query_webgl2 (real GPU time, not the CPU-side
// renderer.info counters) behind a small pipelined query pool so reading a result
// never stalls the GPU waiting on the driver: ISSUE a query this frame, READ it back
// once the driver marks it available, typically a frame or two later.
class GPUTimer {
    constructor(glContext) {
        this.gl = glContext;
        this.ext = glContext.getExtension('EXT_disjoint_timer_query_webgl2');
        // WebGLQuery objects are recycled rather than created per frame. Allocating a
        // new one each frame would leak GPU objects for the driver to reclaim and put
        // an allocation back into the hot path this project deliberately keeps clean.
        this.free = [];
        this.pending = [];
        this.active = null;
        this.lastMs = null;
    }
    get supported() { return Boolean(this.ext); }
    begin() {
        // Depth cap: a driver that never marks results available must not grow the
        // pending queue without bound.
        if (!this.ext || this.active || this.pending.length >= 3) return;
        const query = this.free.pop() ?? this.gl.createQuery();
        this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, query);
        this.active = query;
    }
    end() {
        if (!this.ext || !this.active) return;
        this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
        this.pending.push(this.active);
        this.active = null;
    }
    poll() {
        if (!this.ext) return this.lastMs;
        const gl = this.gl;
        while (this.pending.length && gl.getQueryParameter(this.pending[0], gl.QUERY_RESULT_AVAILABLE)) {
            const query = this.pending.shift();
            // GPU_DISJOINT_EXT means the GPU was interrupted (power state change,
            // context switch) and every in-flight timing is untrustworthy, not just
            // this one -- so the reading is discarded rather than displayed.
            const disjoint = gl.getParameter(this.ext.GPU_DISJOINT_EXT);
            const ns = gl.getQueryParameter(query, gl.QUERY_RESULT);
            this.free.push(query);
            if (!disjoint) this.lastMs = ns / 1e6;
        }
        return this.lastMs;
    }
    dispose() {
        const gl = this.gl;
        if (this.active) { try { gl.endQuery(this.ext.TIME_ELAPSED_EXT); } catch (_) {} this.free.push(this.active); this.active = null; }
        for (const q of this.pending) gl.deleteQuery(q);
        for (const q of this.free) gl.deleteQuery(q);
        this.pending.length = 0;
        this.free.length = 0;
        this.lastMs = null;
    }
}
let gpuTimer = new GPUTimer(gl);
// EffectComposer issues one renderer.render() call per pass, and each of those
// auto-resets renderer.info by default -- so reading info.render.calls right after
// composer.render() would only reflect the *last* pass, not the frame total.
// Taking ownership of the reset (once, before the whole composer pass) makes the
// counter accumulate across every pass for an honest per-frame total.
renderer.info.autoReset = false;

const statsBtn = document.getElementById('stats-btn');
let statsMode = false;
function setStatsMode(next) {
    const value = Boolean(next);
    if (value === statsMode) return;
    statsMode = value;
    statsBtn?.setAttribute('aria-pressed', String(statsMode));
    statsBtn?.classList.toggle('is-on', statsMode);
    // Turning the readout off releases the query objects rather than leaving a
    // pool parked on the GPU for a panel that may never be opened again.
    if (!statsMode) {
        gpuTimer.dispose();
        hudMode.textContent = hudModeLabel();
    }
}
statsBtn?.addEventListener('click', () => setStatsMode(!statsMode));

let fcnt = 0, lastFt = performance.now(), lastFrameNow = performance.now();
let simTime = 0;
let lastFpsShown = -1, lastFpsBucket = '';

// Shader time is wrapped so trigonometric arguments stay in a range where float32
// still has usable phase resolution. Without this, an hour-long session pushes
// sin() arguments past 25,000 and the twinkle/grain terms visibly quantise.
const SIM_TIME_WRAP = 3600;
const FIELD_TIME_WRAP = 8192;
let fieldTime = 0, orbitPhase = 0;
// The opening: dust falls together into the first shape. Skipped for reduced motion.
const BIRTH_SECONDS = 3.0;
let birth = reducedMotionQuery.matches ? 1 : 0;

function resetPerformanceClocks() {
    const now = performance.now();
    lastFrameNow = now;
    lastFt = now;
    fcnt = 0;
    governor.resetWindow(now);
}

// Resolution of the whole chain. The shaders size points in device pixels, so their
// uniforms move with it.
function setRenderRatio(dpr) {
    const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    composer.setPixelRatio(dpr);
    composer.setSize(w, h);
    partMat.uniforms.uPixel.value = dpr;
    starMat.uniforms.uPixel.value = dpr;
    partMat.uniforms.uViewportHeight.value = h * dpr;
}

function applyRenderScale(scale) {
    adaptiveScale = scale;
    setRenderRatio(effectiveDPR());

    const minScale = MIN_RENDER_SCALE;
    const detail = clamp((adaptiveScale - minScale) / (1.0 - minScale), 0, 1);
    const particleRatio = lerp(isMobile ? (ultraLowTier ? 0.45 : 0.58) : (ultraLowTier ? 0.48 : 0.62), 1.0, detail);
    const starRatio = lerp(ultraLowTier ? 0.38 : 0.52, 1.0, detail);
    const minParticles = ultraLowTier ? 8000 : (lowTier ? 12000 : 16000);
    const activeParticles = Math.max(minParticles, Math.floor(N * particleRatio));
    geo.setDrawRange(0, activeParticles);
    partMat.uniforms.uCoverage.value = pointSizeCompensation(activeParticles);
    sgeo.setDrawRange(0, Math.max(200, Math.floor(SN * starRatio)));

    // Scale the post-processing cost with quality, not just the resolution.
    updateCinematicQuality(detail);

    if (!statsMode) hudMode.textContent = hudModeLabel();
    hudParticles.textContent = `${Math.round(activeParticles / 1000)}K PTS`;
}

// Recomputed only when quality or the motion preference changes, rather than being
// rebuilt from scratch on every single frame.
function updateCinematicQuality(detail) {
    const reduced = reducedMotionQuery.matches || ultraLowTier;
    cinPass.uniforms.uCA.value = reduced ? 0.0004 : lerp(0.0002, 0.0007, detail);
    cinPass.uniforms.uGrain.value = reduced ? 0.003 : lerp(0.005, 0.016, detail);
}

// When to step is decided in src/core/quality-governor.js. A tier pinned with
// ?quality= is honoured exactly: no automatic stepping.
function applyGovernor(scale) {
    if (scale !== null) applyRenderScale(scale);
}

function adaptiveQualityHint(reason) {
    if (adaptiveQualityLocked || reason !== 'inference-slow') return;
    applyGovernor(governor.stepDown(0.055, 0.62, performance.now(), 2500));
}

function animate(now = performance.now()) {
    const elapsedMs = now - lastFrameNow;
    const dt = Math.min(Math.max(elapsedMs / 1000, 0), 0.05);
    lastFrameNow = now;
    if (contextPaused || document.hidden) return;
    showStage(stage.tick(now, panelsInUse));
    // Paused means the field's clock stops. Frames are still drawn while the visitor
    // is doing something, so a frozen field can be turned, zoomed and recoloured.
    if (userPaused && now > pausedAwakeUntil) return;
    if (!userPaused) {
        simTime += dt;
        if (simTime > SIM_TIME_WRAP) simTime -= SIM_TIME_WRAP;
        // The field's own clocks are integrated rather than multiplied out in the shader:
        // time x speed jumps the whole field by minutes when a speed slider moves.
        // Real time, not the capped dt: at 10 fps the opening would otherwise take twice as long.
        birth = Math.min(1, birth + clamp(elapsedMs, 0, 250) / 1000 / BIRTH_SECONDS);
        const step = dt * uiV.speed * 0.85;
        fieldTime = (fieldTime + step) % FIELD_TIME_WRAP;
        orbitPhase = (orbitPhase + step * uiV.gravity) % FIELD_TIME_WRAP;
        governor.frame(elapsedMs);
        if (!adaptiveQualityLocked) applyGovernor(governor.evaluate(now));
        fcnt++;
    }
    if (!userPaused && now - lastFt >= 600) {
        const fps = Math.round(fcnt * 1000 / (now - lastFt));
        if (fps !== lastFpsShown) {
            lastFpsShown = fps;
            fpsEl.textContent = `FPS: ${fps}`;
            // Only touch style when the bucket changes, not every 600ms.
            const bucket = fps >= 55 ? 'good' : fps >= 35 ? 'warn' : 'bad';
            if (bucket !== lastFpsBucket) {
                lastFpsBucket = bucket;
                fpsEl.style.color = bucket === 'good' ? 'var(--accent)'
                    : bucket === 'warn' ? 'var(--warning)' : 'var(--danger)';
            }
        }
        if (statsMode) {
            const gpuMs = gpuTimer.poll();
            const calls = renderer.info.render.calls;
            hudMode.textContent = gpuMs != null
                ? `GPU ${gpuMs.toFixed(2)}ms · ${calls} dc`
                : `${calls} draw calls · no GPU timer`;
        }
        fcnt = 0;
        lastFt = now;
    }

    orbit.autoRotate = wantAutoRotate && !userPaused && !reducedMotionQuery.matches;

    // Pointer/hand attractor. Cross-fade the influence AND the world position so the
    // attractor no longer teleports between the hand target and the mouse target the
    // instant influence crosses a hard 0.01 threshold.
    const u = partMat.uniforms;
    const handActive = handInfl > 0.004;
    const targetInfl = handActive ? handInfl : (isMouseActive ? 0.8 : 0);
    u.uHandInfl.value = approach(u.uHandInfl.value, targetInfl, handActive ? 0.5 : 0.12, dt);
    attractorTarget.copy(handActive ? handWorldPos : mouseWorldPos);
    if (u.uHandInfl.value < 0.002) {
        u.uHandPos.value.copy(attractorTarget);
    } else {
        u.uHandPos.value.lerp(attractorTarget, 1 - Math.exp(-dt / (handActive ? 0.045 : 0.108)));
    }

    if (paletteTween) {
        const progress = clamp((now - paletteTween.started) / paletteTween.duration, 0, 1);
        mixRamps(paletteTween.from, paletteTween.to, progress * progress * (3 - 2 * progress), ramp);
        if (progress >= 1) paletteTween = null;
    }

    u.uTime.value     = fieldTime;
    u.uOrbit.value    = orbitPhase;
    applyShape(u, now);
    u.uBirth.value    = birth;
    u.uScale.value    = uiV.scale;
    u.uJetPower.value = uiV.jetPower;
    u.uChaos.value    = uiV.chaos;
    u.uPSize.value    = uiV.psize;

    updateAudioReactivity(dt);
    u.uAudioBass.value   = audioBassSmooth;
    u.uAudioTreble.value = audioTrebleSmooth;
    u.uAudioMid.value    = audioMidSmooth;
    // The beat flash is the one effect that can strobe, so it is dropped entirely for
    // visitors who ask for less motion. For everyone else its rate is limited in dsp.js.
    const beatFlash = reducedMotionQuery.matches ? 0 : audioPulse;
    u.uAudioPulse.value  = beatFlash;

    cinPass.uniforms.uTime.value = simTime;
    // Pulse (onset transient) + mid-bass swell both drive bloom so kick hits AND
    // bass guitar create a visible flash without competing with each other.
    const targetBloom = clamp(uiV.bloom + beatFlash * 0.22 + audioMidBassSmooth * 0.14, 0, 3) * BLOOM_GAIN;
    if (bloomPass.strength !== targetBloom) bloomPass.strength = targetBloom;
    // Fillrate optimization for low-end / no-GPU / software renderers:
    // When bloom is near zero, disable the pass so EffectComposer skips all of its blurs.
    const shouldEnableBloom = targetBloom > 0.004;
    if (bloomPass.enabled !== shouldEnableBloom) bloomPass.enabled = shouldEnableBloom;
    cinPass.uniforms.uGlowOn.value = shouldEnableBloom ? 1 : 0;

    setInfo(shapeMorph.dominant);
    stars.rotation.y = reducedMotionQuery.matches ? 0 : simTime * 0.009;
    // How much of the singularity is on screen decides how strongly its mass bends the stars.
    const holeShare = (shapeMorph.a === 0 ? 1 - shapeMorph.mix : 0) + (shapeMorph.b === 0 ? shapeMorph.mix : 0);
    starMat.uniforms.uHole.value = uiV.scale * holeShare * smooth01(0.35, 0.95, birth);
    starMat.uniforms.uTime.value = simTime;
    skyMat.uniforms.uHole.value = starMat.uniforms.uHole.value;
    // The backdrop turns with the stars: view space to world, then the stars' own rotation.
    skyMat.uniforms.uSkyMatrix.value.setFromMatrix4(
        skyTurn.makeRotationY(-stars.rotation.y).multiply(camera.matrixWorld)
    );

    const currentRadius = camera.position.distanceTo(orbit.target);
    // Only OrbitControls changes the distance between frames, so a difference here is
    // the visitor scrolling or pinching. Adopt it as the new resting distance; the
    // easing below used to pull every manual zoom straight back to the default.
    if (Math.abs(currentRadius - settledRadius) > 1e-3) targetCameraRadius = currentRadius;
    if (isZoomingActive || Math.abs(currentRadius - targetCameraRadius) > 0.5) {
        const lerpedRadius = approach(currentRadius, targetCameraRadius, reducedMotionQuery.matches ? 0.2 : 0.1, dt);
        tempDir.subVectors(camera.position, orbit.target);
        if (tempDir.lengthSq() > 0.0001) {
            tempDir.normalize();
            camera.position.copy(orbit.target).addScaledVector(tempDir, lerpedRadius);
        }
    }

    if (shownShift.x !== fieldShift.x || shownShift.y !== fieldShift.y) {
        const { x, y } = fieldShift;
        const there = reducedMotionQuery.matches || Math.hypot(x - shownShift.x, y - shownShift.y) < 0.0005;
        if (there) shiftField(x, y);
        else shiftField(approach(shownShift.x, x, 0.14, dt), approach(shownShift.y, y, 0.14, dt));
    }

    moveHandCursor(now, dt);
    orbit.update();
    settledRadius = camera.position.distanceTo(orbit.target);
    renderer.info.reset();
    // The GPU timer is only armed while the stats readout is visible: issuing
    // timer queries every frame would cost driver work and hold GPU query objects
    // alive for a number nobody is looking at.
    if (statsMode) gpuTimer.begin();
    composer.render(dt);
    if (statsMode) gpuTimer.end();
}

let pausedByContextLoss = false;
renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    pausedByContextLoss = true;
    contextPaused = true;
    resetPerformanceClocks();
    const banner = document.getElementById('fatal-banner');
    banner.textContent = 'Graphics context was lost. The browser is attempting to restore it…';
    banner.classList.add('visible');
}, false);
renderer.domElement.addEventListener('webglcontextrestored', () => {
    if (pausedByContextLoss) contextPaused = false;
    pausedByContextLoss = false;
    // Extensions and queries from the lost context are dead objects.
    gpuTimer = new GPUTimer(gl);
    resetPerformanceClocks();
    resizeExperience();
    bakeSky();
    document.getElementById('fatal-banner').classList.remove('visible');
    void renderer.compileAsync(scene, camera).catch(error => console.warn('[Renderer] restore precompile skipped', error));
}, false);

let resizeRaf = 0;
function resizeExperience() {
    resizeRaf = 0;
    // A resize event can be queued in the same task as pagehide; without this guard
    // the rAF fires after teardown and touches a disposed renderer/composer.
    if (graphicsDisposed) return;
    const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
    // Turning a phone refits the view, unless the visitor has chosen their own distance.
    const atRest = Math.abs(targetCameraRadius - restingRadius()) < 0.5;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    measureFieldShift();
    if (atRest) targetCameraRadius = restingRadius();
    setRenderRatio(effectiveDPR());
    updateCinematicAspect(w, h);
    // Resizing clears the canvas, so a paused field needs a frame drawn into it.
    wakeWhilePaused();
}
const onWindowResize = () => {
    if (!resizeRaf) resizeRaf = requestAnimationFrame(resizeExperience);
};
window.addEventListener('resize', onWindowResize, { passive: true });

reducedMotionQuery.addEventListener?.('change', () => {
    const reduced = reducedMotionQuery.matches;
    wantAutoRotate = !reduced;
    orbit.autoRotateSpeed = reduced ? 0 : 0.28;
    // Post-processing intensity is now cached rather than recomputed per frame, so it
    // must be refreshed when the preference flips mid-session.
    updateCinematicQuality(clamp((adaptiveScale - MIN_RENDER_SCALE) / (1 - MIN_RENDER_SCALE), 0, 1));
    if (reduced) {
        if (shapeMorph.active) setSlider('shape', shapeMorph.target);
        birth = 1;
        stars.rotation.y = 0;
    }
});

// A MediaStreamTrack cannot be restarted once stopped, so "full teardown on tab
// hide" (documented in README/ARCHITECTURE) means re-acquiring the camera and
// microphone when the tab becomes visible again. Remember what was wanted at hide
// time so only those inputs come back, and never resurrect one the visitor had
// turned off before the tab left.
//
// "Wanted" includes an input that is still starting. Loading the gesture engine can
// take many seconds, and checking only for 'on' let a camera that was starting come
// up, and stay live, in a tab nobody was looking at.
let resumeCamera = false;
let resumeAudio = false;
function resumeSuspendedInputs() {
    if (document.hidden) return;
    // An interrupted start may still be unwinding; its own `finally` calls back here.
    if (resumeCamera && !neuralBusy) {
        resumeCamera = false;
        void enableNeuralLink();
    }
    if (resumeAudio && !audioBusy) {
        resumeAudio = false;
        void enableAudioReactivity();
    }
}
document.addEventListener('visibilitychange', () => {
    resetPerformanceClocks();
    cancelVideoInference();
    if (document.hidden) {
        if (neuralState !== 'off') {
            resumeCamera = true;
            stopCameraTracks({ disposeBackend: true });
            setNeuralStatus('Camera paused while this tab is hidden.');
        }
        if (audioState !== 'off') {
            resumeAudio = true;
            stopAudioTracks();
            setAudioStatus('Microphone paused while this tab is hidden.');
        }
    } else {
        resumeSuspendedInputs();
    }
});

let graphicsDisposed = false;
function cleanupGraphics() {
    if (graphicsDisposed) return;
    graphicsDisposed = true;
    renderer.setAnimationLoop(null);
    // Cancel anything still scheduled before the GPU objects go away.
    if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
    clearPointerTimeout();
    window.removeEventListener('resize', onWindowResize);
    stopCameraTracks({ disposeBackend: true });
    stopAudioTracks();
    try { gpuTimer.dispose(); } catch (_) {}
    orbit.dispose();
    geo.dispose();
    partMat.dispose();
    sgeo.dispose();
    starMat.dispose();
    skyGeo.dispose();
    skyMat.dispose();
    skyTarget.dispose();
    lorenzTexture.dispose();
    for (const pass of composer.passes) {
        try { pass.dispose?.(); } catch (_) {}
    }
    try { composer.renderTarget1?.dispose(); } catch (_) {}
    try { composer.renderTarget2?.dispose(); } catch (_) {}
    composer.dispose();
    renderer.dispose();
    // dispose() alone does not guarantee the driver releases the context on every
    // platform; forcing the loss makes teardown deterministic.
    try { renderer.forceContextLoss(); } catch (_) {}
    renderer.domElement.remove();
    scene.clear();
}

// pagehide can participate in the back/forward cache. Never destroy GPU state for a persisted page.
window.addEventListener('pagehide', (event) => {
    if (event.persisted) {
        stopCameraTracks({ disposeBackend: true });
        setNeuralStatus('Camera off. Page suspended.');
        stopAudioTracks();
        setAudioStatus('Sound off. Page suspended.');
    } else {
        cleanupGraphics();
    }
});

window.addEventListener('pageshow', (event) => {
    if (event.persisted && !graphicsDisposed) {
        resetPerformanceClocks();
        renderer.setAnimationLoop(animate);
    }
});

resizeExperience();
applyRenderScale(adaptiveScale);

// Compile scene materials early when KHR_parallel_shader_compile is available.
try {
    await renderer.compileAsync(scene, camera);
} catch (error) {
    console.warn('[Renderer] shader precompile skipped', error);
}
renderer.setAnimationLoop(animate);

// Last-resort safety net for anything the individually-guarded paths miss (e.g. an
// internal Three.js throw inside composer.render()). Deduped per message so a
// repeating per-frame failure cannot spam the console; the loop keeps running and
// recovers when the transient condition clears.
let lastUnhandledSignature = null;
const reportUnhandled = (message) => {
    if (lastUnhandledSignature === message) return;
    lastUnhandledSignature = message;
    console.warn('[Unhandled]', message);
};
window.addEventListener('unhandledrejection', (event) => reportUnhandled(String(event.reason)));
window.addEventListener('error', (event) => reportUnhandled(event.message));

// Readiness flag for automated tests. Set only after every binding is initialised
// and the render loop is live -- it previously fired mid-module, before `fpsEl` was
// even declared, so a test that acted on it immediately could hit a temporal dead
// zone.
window.__qsReady = true;
document.body.dataset.qsReady = 'true';
{
    // A slow load that finished after all: take back the notice from src/boot.js.
    const banner = document.getElementById('fatal-banner');
    if (banner.dataset.notice === 'boot') banner.classList.remove('visible');
}
// Greet once the opening has played and the panels are in.
scheduleIntro(reducedMotionQuery.matches ? 1400 : 3600);

// Test-only surface for the gesture recognition pipeline.
//
// The classifier is pure, deterministic maths over 21 landmarks, but it is the one
// part of this app that cannot be exercised through the UI without a physical hand
// in front of a physical camera. Exposing the pure functions lets the suite verify
// recognition, hysteresis and release behaviour against synthetic poses.
window.__qsGesture = Object.freeze({
    geometryGestureScores,
    fuseGestureScores,
    updateGestureTemporal,
    resetGestureTemporal,
    mediaPipeGestureScores,
    handToScreen: (x, y, out, viewAspect = camera.aspect) => handToScreen(x, y, gestureFrameAspect, viewAspect, out),
    applyGesture,
    releaseGesture: resetGestureDynamics,
    // Runs one reading of the camera through everything that follows it.
    feed(result, nowMs) { neuralState = 'on'; document.body.classList.add('hand-tracking'); handleGestureResult(result, nowMs); },
    animationState: () => ({
        handInfl,
        handWorldPos: { x: handWorldPos.x, y: handWorldPos.y, z: handWorldPos.z },
        targetCameraRadius,
        cameraRadius: camera.position.distanceTo(orbit.target),
        simTime,
        isZoomingActive,
        chaos: uiV.chaos,
        uHandInfl: partMat.uniforms.uHandInfl.value,
        uHandPos: { x: partMat.uniforms.uHandPos.value.x, y: partMat.uniforms.uHandPos.value.y, z: partMat.uniforms.uHandPos.value.z }
    }),
    THREE,
    camera,
    hand: () => ({ ...hand, target: hand.target.toArray() }),
    engine: () => gestureEngine && { place: gestureEngine.place, delegate: gestureEngine.delegate },
    thresholds: Object.freeze({
        GESTURE_ACTIVATE, GESTURE_SWITCH, GESTURE_HOLD,
        GESTURE_MARGIN, GESTURE_IDLE_MARGIN,
        GESTURE_CONFIRM_SEC, GESTURE_RELEASE_SEC
    }),
    setFrameAspect(a) { gestureFrameAspect = a; },
    state: () => gestureMachine.snapshot()
});

// Test-only surface for the Web Audio reactivity pipeline. Like __qsGesture above,
// this exposes pure functions so the onset detector and band-splitting maths can be
// exercised with synthetic frequency-bin arrays instead of a live microphone.
window.__qsAudio = Object.freeze({
    computeAudioBandBins,
    computeAudioBands,
    detectAudioOnset,
    state: () => ({
        audioState,
        bassSmooth:    audioBassSmooth,
        midBassSmooth: audioMidBassSmooth,
        midSmooth:     audioMidSmooth,
        trebleSmooth:  audioTrebleSmooth,
        pulse:         audioPulse,
        flash:         partMat.uniforms.uAudioPulse.value
    }),
    // The real AudioContext state, so a test can assert the reported UI state and the
    // actual audio graph agree -- the exact thing the stale-session race broke.
    contextState: () => audioCtx?.state ?? 'none'
});

// Test-only surface for URL state serialization, so Playwright specs can verify the
// hash schema without needing clipboard permissions in every test environment.
window.__qsState = Object.freeze({
    serialize: () => serializeShareState(uiV),
    parse: (hash) => parseShareHash(hash),
    uiV: () => ({ ...uiV }),
    quality: () => ({ ...qualityProfile, adaptiveScale, locked: adaptiveQualityLocked })
});

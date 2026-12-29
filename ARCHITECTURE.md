# Quantum Singularity: Architecture

## 1. System overview

Quantum Singularity is a static WebGL 2 application written as native ES modules with no build step. Three input channels (pointer, hand gestures, microphone) are reduced to a small set of shader uniforms. The GPU computes every particle from those uniforms each frame.

```mermaid
flowchart TB
    subgraph worker [Worker]
        rec[MediaPipe GestureRecognizer<br/>WASM]
    end
    subgraph browser [Browser main thread]
        video[HTMLVideoElement<br/>camera] -- requestVideoFrameCallback --> eng[engine.js<br/>one frame at a time]
        eng -- ImageBitmap --> rec
        rec -- landmarks + categories --> cls[classifier.js<br/>which fingers are straight]
        cls --> att[attention.js<br/>cover a resting hand]
        att -. box to skip .-> eng
        cls --> sm[state-machine.js<br/>EMA + hysteresis]
        sm --> map[controls.js<br/>One-Euro, reach, grip]
        mic[Microphone] --> an[AnalyserNode FFT] --> dsp[dsp.js<br/>bands + onset]
        ptr[Pointer] --> map
        map --> uni[Uniforms]
        dsp --> uni
        prof[device-profile.js<br/>tier + budgets] --> gov[Frame-time governor<br/>DPR, draw range]
    end
    uni --> gpu[Vertex shader: 6 procedural shapes, lens<br/>→ bloom → final pass → sRGB]
    gov -.-> gpu
```

### Module map

| Module | Role | Depends on |
| :--- | :--- | :--- |
| `src/main.js` | Composition root: renderer, composer, UI, camera and microphone lifecycles, render loop, test surfaces | everything below, Three.js |
| `src/core/math.js` | `clamp`, `lerp`, `approach` (frame-rate-independent exponential easing), `OneEuroFilter`, `createLcg` | none |
| `src/core/device-profile.js` | `classifyGPU`, `pickTier`, `computeQualityProfile`, `parseQualityOverride` | none |
| `src/core/quality-governor.js` | `createQualityGovernor`: turns frame times into quality steps | none |
| `src/core/shape-morph.js` | `createShapeMorph`: which two shapes are blended, and by how much | none |
| `src/core/gaussian.js` | `gaussianTaps`: blur weights that read two texels at a time | none |
| `src/core/stage.js` | `createStage`: when the panels wait for the opening, show, and step back | none |
| `src/gesture/engine.js` | `createGestureEngine`: downloads and caches the model, runs the recognizer in a worker, falls back to the page | `gesture/recognizer`, `gesture/delegate-trial`, MediaPipe |
| `src/gesture/worker.js` | The worker: fetches MediaPipe with its hash checked, then answers one frame at a time | `gesture/recognizer`, MediaPipe |
| `src/gesture/recognizer.js` | `openRecognizer`, `recognize`: the MediaPipe calls the worker and the page share | none |
| `src/gesture/delegate-trial.js` | `createDelegateTrial`: whether to change from CPU to GPU or back | none |
| `src/gesture/attention.js` | `createAttention`: which hand to cover so that the other one is found | none |
| `src/gesture/controls.js` | `handToScreen`, `createHandFilter`, `createPointer`, `createGrip`: what a recognised hand does | `core/math` |
| `src/gesture/classifier.js` | `geometryGestureScores`, `mediaPipeGestureScores`, `fuseGestureScores` | `core/math` |
| `src/gesture/state-machine.js` | `createGestureStateMachine`, `GESTURE_THRESHOLDS` | `core/math` |
| `src/audio/dsp.js` | `computeAudioBandBins`, `computeAudioBands`, `detectAudioOnset` | `core/math` |
| `src/state/share-link.js` | `serializeShareState`, `parseShareHash` | none |
| `src/render/palettes.js` | `PALETTES`, `paletteRamp`, `mixRamps`, sRGB to linear conversion | none |
| `src/render/lorenz.js` | `buildLorenzOrbits`: the Lorenz system integrated into texture data | none |
| `src/render/bloom.js` | `createBloomPass`: the glow, as a composer pass | `core/gaussian`, `shaders/bloom`, `shaders/nebula` |
| `src/render/shaders/*` | GLSL sources as string exports: `particles`, `lens`, `stars`, `nebula`, `bloom`, `cinematic` | `render/lorenz` |
| `src/boot.js` | Classic script outside the module graph: shows a notice when the app stalls or fails to load | DOM |
| `src/fonts.js` | Classic script: switches the web-font stylesheet on once it has loaded | DOM |
| `vendor/three-0.185.1/` | The 9 Three.js files the app loads, copied unmodified from npm | none |

The rule is to push side effects to the edges. Everything except `main.js`, `gesture/engine.js`, `gesture/worker.js`, `render/bloom.js` and the two loader scripts is free of DOM and Three.js, so the logic is unit-tested directly in Node (`tests/unit/`). The same functions are also exposed to browser tests as `window.__qsGesture` and `window.__qsAudio`.

---

## 2. Rendering

- **Renderer**: Three.js 0.185.1 `WebGLRenderer` on a WebGL 2 context. The particle, star, nebula and final-pass shaders are GLSL ES 3.00.
- **Procedural particles**: the only attribute is `aIndex`, a shuffled, normalised index. Every other random value comes from an integer hash (PCG3D) of `gl_VertexID`. The vertex shader evaluates the current shape, and during a morph the next one too. Each shape returns a position, a velocity, a place in the colour ramp, a brightness and an orbital speed. Then come curl noise, the beat wave, the opening collapse, tilt and spin, the pointer vortex, Doppler beaming and the lens, in that order.
- **Index shuffle**: a seeded Fisher-Yates shuffle (LCG seed `0x9e3779b9`) decorrelates buffer order from position along the shape, so `setDrawRange` trimming thins the field uniformly.
- **Shapes**:
  1. Singularity: a thin disk with Keplerian speeds, a two-armed density wave and helical jets
  2. Quantum lotus: five whorls of petals, each turned from the last by the golden angle, on rippling water
  3. 4D tesseract: 32 edges, 24 faces and 16 vertices, turned in the x-w and y-w planes, projected 4D to 3D in perspective
  4. Clifford attractor: the map itself, iterated seven times per particle per frame
  5. Hopf fibration: linked circles of S³ on four nested tori, projected stereographically
  6. Lorenz attractor: 32 orbits integrated once with fourth-order Runge-Kutta (`render/lorenz.js`), stored in a float texture and ridden by the particles

  Formulas are in [llms-full.txt](./llms-full.txt).
- **Morph** (`core/shape-morph.js`): goes straight from the shape on screen to the chosen one in 1.7 s, whatever their numbers. A new choice in mid-morph finishes the current one in 0.26 s first, so nothing jumps.
- **Clocks**: the field keeps its own time (`fieldTime`) and orbital phase (`orbitPhase`), advanced each frame by the slider values. Moving a slider changes the rate, never the position.
- **Gravitational lens** (`shaders/lens.js`): a thin-lens model shared by the particles, the stars and the nebula. It yields two images; the first lifts the far side of the disk over the shadow, the second forms the photon ring. Images carry the light their magnification implies, capped at 2.6. The weak-field formula is not accurate near the hole, so second images are placed just outside the shadow by hand.
- **Sprites**: each particle is an oriented Gaussian streak along its projected velocity. Its total light is fixed: drawn larger than its true size (to avoid shimmer) or stretched, it is dimmed by the area it gained. Longest streak: 2.1, 2.7 or 3.2 times the width, by tier. Sprite width is multiplied by `sqrt(28000 / drawnCount)` above 28K particles (`pointSizeCompensation` in `core/device-profile.js`), so a larger tier adds detail instead of light.
- **Colour** (`render/palettes.js`): five-stop ramps from cold to hot, converted to linear light once. A change of palette fades over 0.6 s from the colours on screen.
- **Backdrop**: the nebula is painted once into a panorama at start-up (again after a lost context) and sampled through the lens by a full-screen triangle. The minimal tier leaves it out.
- **Post-processing**: `RenderPass` → the site's own bloom pass (`render/bloom.js`, disabled when strength ≈ 0) → final `ShaderPass`, which adds the glow. The bloom draws what Three.js's `UnrealBloomPass` drew with the same mix, to within one 8-bit step, using about 40 % fewer texture reads in its blurs, no depth buffers and no full-screen blend. Composer and bloom targets are half-float where the device can render to them, 8-bit otherwise. The bloom is sized in CSS pixels, so its glow is equally wide at every pixel ratio and in saved images. Particles whose peak light is under 0.016 are thinned at random and the kept ones carry the light of the rest, which cuts the pixels blended on the black hole by about a third. In an HDR frame one NaN would be blurred over the whole screen, so the shaders never rely on maths GLSL leaves undefined. Bloom uses its own bright-pass shader, which levels off for very bright sources, and narrower mip weights than the default; without them the brightest rim lays a haze over the shadow. The final pass does chromatic aberration, vignette, tone mapping, the sRGB encode, grain and a one-step dither. It replaces Three.js's `OutputPass`.
- **Tone mapping**: the curve runs on the brightest channel and the other two follow, with a quarter of the per-channel result mixed in. A curve on each channel alone turns every dense region white.
- **Camera distance**: 140 units, more on screens narrower than 4:5, so the shapes fit across a phone held upright.
- **Point size**: `projectionMatrix[1][1] × viewport height`, so perspective scaling tracks the field of view and the window.
- **Fragment shader**: no `discard`. Every falloff reaches zero inside the sprite, so the additive write is a no-op and framebuffer compression stays enabled on tile-based GPUs.

### Quality tiers

| Tier | Chosen when | Desktop / mobile particles | Planned DPR | Sharpest DPR | Camera readings |
| :--- | :--- | ---: | ---: | ---: | ---: |
| minimal | software renderer; or ≤ 2 GB memory with ≤ 2 cores; or Data Saver on mobile | 28,000 / 18,000 | 1.0 | 1.25 | 24 /s |
| low | integrated GPU, ≤ 4 GB memory, ≤ 4 cores, or Data Saver | 48,000 / 30,000 | 1.25 / 1.15 | 1.6 / 1.75 | 30 /s |
| medium | otherwise | 82,000 / 52,000 | 1.75 / 1.6 | 2.0 | 30 /s |
| high | discrete GPU (or an unreported GPU with ≥ 10 cores) not ruled out above | 110,000 / 52,000 | 2.0 / 1.6 | 2.0 | 30 /s |

At runtime a governor (`core/quality-governor.js`) compares the measured frame rate with the target (58 FPS on desktop, 50 on mobile and minimal, or what the display can show if that is less). It steps the pixel ratio and the draw range, with a dead zone and a cooldown. Four rules keep it from giving quality away for nothing, or keeping quality the device cannot afford:

- **The display's refresh rate is estimated from the 10th percentile of frame times**, so one early frame cannot make a 60 Hz panel look like a 144 Hz one that is falling behind.
- **A frame-rate cap is recognised.** If the lowest quality is less than 1.15 times faster than the highest, resolution is not what limits the rate (a 30 FPS battery saver, for example), and full quality is restored.
- **The plan is not the limit.** A device that holds its full frame rate at the planned resolution goes on to the sharper one. Quality above the plan is kept only at full frame rate, so a phone that slows down as it warms up gives that up first.
- **Raising quality is a trial.** Steps grow while they succeed. If the frame rate falls the step is undone, and the wait before the next attempt doubles. Without this the governor oscillated on hardware that can almost hold the target.

`?quality=` pins a tier and disables the governor. Render targets are reallocated once per quality step.

---

## 3. Gesture pipeline

- **Scheduling**: `requestVideoFrameCallback` hands new camera frames to the engine, which reads one at a time. A frame that arrives while the last is being read is taken as soon as the engine is free, so no time is lost waiting for the one after. With no hand in sight for 2.5 s the rate drops to 15 a second. Media timestamps are rebased onto `performance.now()` and kept strictly monotonic.
- **Where it runs**: in a module worker, so a reading that takes 60 ms does not cost the picture four frames. The worker fetches MediaPipe itself and checks its hash, because import maps do not reach workers. If the worker cannot start, the recognizer runs on the page, at 10 to 15 readings a second.
- **CPU or GPU**: a phone's or laptop's GPU is busy with the field, so the CPU is tried first there, and the GPU first on discrete cards. If the first is slow (over 65 ms a reading) the other is tried, and the faster one stays. Each attempt gets a worker of its own, since MediaPipe's runtime loads only once in each.
- **Model**: `gesture_recognizer.task` (float16). The camera permission is requested before the model downloads. The model is validated by its file signature (`TFL3` or ZIP) and a size floor, then cached in CacheStorage. A cached file that fails validation is evicted.
- **Shape**: each finger gets a straightness from three signs that fail in different ways: the bend at its middle joint, how far the tip reaches from the wrist, and whether it still runs the way the palm does. A gesture's score is mostly its worst finger, so three right fingers cannot hide a wrong one. `Open_Palm` and `Victory` also need a raised hand, `Open_Palm` a palm that is not edge-on, fingers that point up rather than across (which is how a hand holds a phone), and `Victory` a thumb that is not out (that is a count of three). With the thumb folded across the palm, a fourth finger lying on its neighbour is taken as one the model made up, and three fingers are no palm. Missing or non-finite landmarks are tolerated.
- **Trained classifier**: it can only help. Above 0.70 it lifts a gesture whose shape scored over 0.30 to 0.80. Its "None" is ignored, because on photographs it says so of most hands shown from the back.
- **Resting hand**: the model reports one hand. When that one hangs at rest for 300 ms, its box is painted over in the frames that follow, for 1.5 s at a time, and the model finds the other hand.
- **Temporal state machine**: asymmetric EMA (τ 45 ms attack, 130 ms release). Activation needs a score ≥ 0.64 with a 0.09 lead, held for 85 ms. A switch needs ≥ 0.74 and a 0.10 margin over the incumbent. Release comes after 200 ms below 0.44, accumulated independently of the challenger, so a flickering challenger cannot block release. Each sample contributes at most 64 ms (0.75 × 85 ms) toward confirmation, so two agreeing samples are always required, even at 8 a second. A confirmed gesture survives 250 ms without a hand, which is what a fast movement does to the camera.
- **Mappings**: the middle 72 % by 50 % of the camera frame covers the whole screen, so no edge needs a hand half out of the picture. `Pointing_Up` puts the fingertip there and raycasts it onto a camera-facing plane through `orbit.target`. `Open_Palm` and `Victory` take hold of the current zoom and Chaos and change them only as the hand moves from where it started, past a small dead zone. All go through One-Euro filters that open with speed. A ring on the picture shows where the hand is and what it is doing.

---

## 4. Audio pipeline

- `getUserMedia({ audio: true })` → `MediaStreamAudioSourceNode` → `AnalyserNode` (`fftSize = 1024`, `smoothingTimeConstant = 0`). Smoothing is done on the CPU with frame-rate-independent easing.
- `computeAudioBandBins` maps sample rate and FFT size to four bands once per stream: sub-bass 20-80 Hz, mid-bass 80-250 Hz, mids 250-2000 Hz, treble 2-8 kHz. `computeAudioBands` averages them each frame into a caller-owned object, with no allocation.
- `detectAudioOnset`: a pulse fires when `bass > 1.4 × slowAverage + 0.05`, so detection adapts to the track's loudness. A 340 ms cooldown limits pulses to three in any second. This is a safety limit, not a tuning value: a pulse changes the brightness of most of the screen, and WCAG 2.3.1 sets three flashes per second as the maximum.
- Uniforms:
  - `uAudioBass` (55 % sub-bass, 45 % mid-bass) swells the field radially.
  - `uAudioMid` moves particles toward the hot end of the colour ramp.
  - `uAudioTreble` scales curl turbulence and particle energy.
  - `uAudioPulse` sends a bright wave outward through the shape and lifts particle light and bloom. It stays at zero under `prefers-reduced-motion`.
- **Lifecycle parity with the camera**:
  - a session counter guards against stale enable/disable races
  - every `getUserMedia` failure has a named error message
  - both streams are fully stopped on tab hide, including one that is still starting, and re-acquired only if they were wanted
  - both are torn down on unload and when the page enters the bfcache

---

## 5. Interface

- **Stage** (`core/stage.js`): the page opens with the title over the forming field; the panels fade in after 2.2 s, or at the first press or key. After 7 s without input they fade out, and any movement brings them back. They stay while a dialog, the welcome card, the drawer or the statistics are open, while the field is paused, while the mouse rests on one, and while keyboard focus is inside. The vision panel also stays while the camera is on. The phase is a `data-stage` attribute on `<body>` and CSS does the rest. Both retreats are off under `prefers-reduced-motion`.
- **First run**: the field is shown first. A non-modal welcome card takes the status bar's place and offers the two ways in ("Enable hand control" and "Explore with mouse") plus a link to the full guide. It never takes focus, and any choice, `Esc`, `H`, the camera button, the controls, a shape key, or turning or zooming the view dismisses it for good.
- **Guide (`H`) and Build notes (`B`)**: modal dialogs with a shared focus trap, an `inert` background, mutual exclusion and focus restoration.
- **Stats (`P`)**: `GPUTimer` wraps `EXT_disjoint_timer_query_webgl2` with two-deep pipelined queries, so a result is never awaited synchronously. `renderer.info.autoReset` is disabled and reset once per frame, so the draw-call count covers every composer pass.
- **Compact layout**: at `(max-width: 768px), (max-height: 480px)` the control panel becomes a drawer: a sheet along the bottom of an upright phone (`(max-width: 600px) and (min-height: 481px)`), at the right on one held sideways. While it is open `camera.setViewOffset` slides the field to the middle of the free space, so a setting can be seen working; a saved picture is taken without the shift. `main.js` and `styles.css` use the same queries, and the static audit checks that they do.
- **Zoom**: the camera eases toward a target distance. OrbitControls is the only other thing that moves it, so a change in distance between frames is the visitor scrolling or pinching, and becomes the new target.
- **Pause (`Space`)**: stops the field's clock, not the renderer. A paused field is redrawn for a second after each interaction, so it can still be turned, zoomed and recoloured.
- **Save image (`S`)**: renders one frame at up to twice the window size (at most 3840 × 2160 pixels in total) through the live composer, so the file matches the screen and no second WebGL context is needed.
- **Share links (`C`)**: scene state serialises to `#t=…&p=…&sc=…`. Parsing validates each key independently, so an absent topology never resets the scene. A changed hash is applied without a reload.

---

## 6. Delivery and security

- **Static files only**: no Functions, Middleware or server-side code.
- **Three.js is vendored**: the 9 files the app loads (800 KB, about a quarter of that compressed) are committed under `vendor/` and served from the same origin with a one-year immutable cache. They used to come from a CDN, which made the whole page depend on a second host: when that request stalled, nothing worked and nothing said so. `npm run vendor` copies them from `node_modules` and updates the import map, the preloads and the CSP hash.
- **MediaPipe stays on a CDN**: it is about 12 MB with its WASM and is needed only once the camera is enabled. Version 0.10.35 loads from jsdelivr, with unpkg as a fallback. The worker loads it as a `blob:` made from bytes whose hash was checked, which is why the CSP allows `blob:` scripts.
- **Import map with SRI**: every library module carries a `sha384` hash: all 9 Three.js files, including the ones imported by other files, and MediaPipe's `vision_bundle.mjs` from both CDNs. The static audit walks the import graph, recomputes each vendored file's hash, and compares the files with the installed npm release. MediaPipe's own loader fetches its WASM files, and does so without a hash check. Enforcement requires Chrome 127+, Firefox 138+ or Safari 18.4+; older browsers ignore the integrity map.
- **Strict CSP**: `script-src` has no `'unsafe-inline'`. The app moved from one inline module to `src/`, which left the import map as the only inline script. Because it changes only when a dependency does, it is allowed by its SHA-256, and the static audit recomputes the hash so an edited import map cannot silently blank the production site. The async web-font `onload` trick was replaced with a plain stylesheet link, because inline event handlers are blocked. `tests/csp.spec.ts` boots the whole app under the exact production headers and fails on any `securitypolicyviolation`; a negative control with a corrupted hash fails as expected.
- **Other headers**: HSTS (2 years), `nosniff`, `X-Frame-Options: DENY`, COOP `same-origin`, `Referrer-Policy`, and a Permissions-Policy restricting camera and microphone to this origin.
- **Deploy set**: `.vercelignore` excludes tests, scripts, tooling and `docs/`. The static audit checks that nothing the site links to, including the markdown docs advertised in `llms.txt`, is excluded.
- **PWA**: `manifest.json` with maskable 192 and 512 icons and an apple-touch-icon.

---

## 7. Testing

See [VALIDATION.md](./VALIDATION.md). There are three layers, all gated in CI:
- a 13-check static audit
- 243 Node unit tests with coverage thresholds
- 140 Playwright browser tests on headless Chromium with SwiftShader

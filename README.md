<div align="center">

# Quantum Singularity

**A particle field you play with your hands.**

Up to 110,000 GPU particles that follow your hand through the camera, pulse with your music,<br>
and swirl around your mouse, all computed in the browser and with nothing uploaded.

[**▶ Open the live demo**](https://quantumsingularity.vercel.app/) &nbsp;·&nbsp; [How it works](#how-it-works) &nbsp;·&nbsp; [Architecture](./ARCHITECTURE.md) &nbsp;·&nbsp; [Validation report](./VALIDATION.md)

[![CI](https://github.com/Ibrahim-Salman19/quantum-singularity/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Ibrahim-Salman19/quantum-singularity/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](./LICENSE)
![WebGL 2](https://img.shields.io/badge/WebGL-2-5a6b73.svg)
![No build step](https://img.shields.io/badge/build-none-5a6b73.svg)

<img src="./docs/media/hero.gif" alt="A black hole with a lensed accretion disk dissolves into a lotus, a Clifford attractor and a Lorenz butterfly, then forms again" width="480">

<sub>720p loop: <a href="./docs/media/hero.mp4">MP4</a> · <a href="./docs/media/hero.webm">WebM</a></sub>

</div>

---

## Try it in 30 seconds

1. **Open the [live demo](https://quantumsingularity.vercel.app/)** and move your mouse (or drag a finger). The field winds up around it.
2. **Click "Enable hand control"** and raise a hand to the camera:

   | Gesture | Effect |
   | :--- | :--- |
   | ☝️ Point | The field winds up around your fingertip |
   | ✋ Open palm | Push toward the camera to fly in, pull back to fly out |
   | ✌️ V sign | Slide sideways to change the turbulence |

3. **Click "Enable microphone"** and play some music. Bass swells the field, mids warm its colour, treble roughens it, and each beat sends a bright wave outward, at most three times a second.
4. **Press `1`-`6`** to morph between six shapes (a lensing black hole, a lotus, a tesseract, the Clifford attractor, the Hopf fibration and the Lorenz attractor), `F` for a clean full-screen view and `H` for the guide.

Camera and microphone are opt-in. Video and audio are analysed on your device and never leave the browser.

<img src="./docs/media/interface.png" alt="The full interface: control surface on the left, hand-tracking panel on the right, performance readout at the bottom" width="100%">

---

## Highlights

| | |
| :--- | :--- |
| **A black hole that bends light** | The accretion disk, the stars and the nebula behind them go through the same gravitational lens, so the far side of the disk stands up over the shadow and a photon ring closes around it. The side turning toward you is brighter, as Doppler beaming predicts. |
| **Shapes that are what they are called** | The Clifford attractor is the iterated map, the Lorenz butterfly is integrated with Runge-Kutta, the Hopf fibres are linked circles from S³, and the tesseract has its 32 edges and 24 faces. |
| **Hand control measured on photographs** | MediaPipe finds the hand, a hand-written classifier reads which fingers are straight, and a time-based state machine decides. Of 960 hands in photographs of people it was not tuned on, 94 % get the right gesture, counting those the tracker does not find; before, 66 % did. It runs in a worker, so the picture keeps moving. |
| **The picture has the stage** | The field forms under the title alone, then the panels fade in. Leave the mouse still for seven seconds, or play with your hands, and they step back until you move it. |
| **Zero CPU particle work** | The particle field has no position buffer. Every position is computed in the vertex shader from a shuffled index and a hash of its number, so the CPU uploads nothing per frame. |
| **Frame-rate independent everywhere** | Smoothing, debouncing and easing run on elapsed seconds, not frame counts, and behave the same at 30 Hz and 144 Hz. This is pinned by tests at 30/60/120/144 Hz. |
| **Adapts to the device** | GPU and device probing picks a tier at boot (software renderer, integrated or discrete GPU), then pixel ratio and particle count follow the measured frame time. Quality is only given up while that actually makes the display faster, and a device with power to spare gets a sharper picture than its tier planned. |
| **Tested like a product** | 243 unit tests (100 % line coverage of the logic modules), 140 browser tests in headless Chromium, and a 13-check static audit, all gated in CI. |
| **Locked-down delivery** | Strict CSP with no `'unsafe-inline'` script, `sha384` hashes on every library module, HSTS and a same-origin camera/microphone policy. A browser test boots the app under the exact production headers. |
| **No build step** | Native ES modules and an import map. Three.js is committed in `vendor/`, so the repository is the deployable site and runs without any CDN. |

---

## How it works

```mermaid
flowchart LR
    subgraph input [Inputs, all on-device]
        cam[Camera] --> mp[MediaPipe hand model<br/>WASM, in a worker]
        mp -- 21 landmarks --> geo[Shape classifier<br/>which fingers are straight]
        mp -. second opinion .-> geo
        geo --> sm[Temporal state machine<br/>EMA + hysteresis]
        mic[Microphone] --> fft[FFT] --> dsp[4-band DSP<br/>+ onset detector]
        mouse[Mouse / touch]
    end
    sm --> uni[Shader uniforms]
    dsp --> uni
    mouse --> uni
    uni --> vs[Vertex shader<br/>6 shapes, gravitational lens]
    vs --> bloom[Bloom<br/>HDR] --> cine[Final pass<br/>tone map, CA, vignette, grain] --> out[sRGB output]
    tier[Device tier +<br/>frame-time governor] -.-> vs
    tier -.-> bloom
```

All three inputs end up as a handful of uniforms on one shader. The CPU's job each frame is to update those uniforms; the GPU computes every particle from scratch.

### Engineering notes

**Positions are never computed on the CPU.** Each particle carries only a shuffled index; everything else that is random about it comes from an integer hash of its vertex number. The vertex shader turns these into a position, a velocity, a temperature and a brightness for the current shape, morph progress, chaos, pointer and audio level. Dropping the usual `N × 3` position buffer removed 1.3 MB of data that was being bound on every draw.

**Light is counted, not guessed.** Particles are added together in half-float linear light, so a dense region can be many times brighter than the display. Two rules keep that from turning into a white blob. Each sprite carries a fixed amount of light: one that would be smaller than a pixel is drawn larger and dimmer, and a streak is dimmed by how far it is stretched, so brightness means density at every zoom level, resolution and particle budget. And the tone map works on the brightest channel and lets the other two follow, so dense regions get brighter without losing their colour. A test renders all six shapes at the 110,000-particle tier and fails if they wash out, fill the frame or go grey.

**The lens is a real one, with its limits marked.** Each particle behind the hole is moved to where a thin gravitational lens would show it, and brightened by how much that image is stretched. About one in seven shows the second image instead, which piles up into the photon ring. The formula is a weak-field one and is wrong close to the hole, so second images are placed just outside the shadow rather than where it would put them. [`lens.js`](./src/render/shaders/lens.js) says exactly what is physics and what is not.

**Quality reductions are invisible.** The index sets where a particle sits along its shape, so trimming the draw range under load used to cut the outer edge off the disk. The index buffer is shuffled once with a seeded Fisher-Yates, which decorrelates buffer order from position: drawing fewer particles now thins the field evenly.

**The shape of the hand decides, because that is what the photographs said.** Gestures used to be a weighted vote in which MediaPipe's trained classifier had the majority. It is sure of textbook poses and answers "None" for most others people make: a palm with the fingers together, or the back of the hand. Measured on photographs of real hands, the vote recognised 29 % of open palms shown from the back and 20 % of such V signs. Now the straightness of each finger decides, with limits set from one set of photographs and checked on another, and the trained classifier can only add a gesture the shape already half supports. [VALIDATION.md](./VALIDATION.md#hand-gestures-on-photographs) has the numbers, including what got slightly worse.

**A gesture takes hold where it is.** Showing a palm used to jump the zoom to whatever the distance of the hand meant, and showing a V set the turbulence to wherever the hand happened to be. Both now start from the current value and change it only as the hand moves. Losing the hand for a quarter of a second, which is what motion blur does, changes nothing. The other hand, resting in view, is painted over before the frame is read, because the model reports one hand and picked the wrong one in 27 % of the photographs that showed two.

**Low reading rates were a real failure mode, found by tests.** At 8 readings a second one sample spans 125 ms, longer than the 85 ms confirmation window. A single misread frame after a pause could therefore confirm a gesture on its own. Each sample's contribution is now capped, so confirmation always needs two agreeing samples, and a test pins the behaviour at 8 a second.

**Audio uses an adaptive noise floor.** Band boundaries (80 / 250 / 2000 / 8000 Hz) are mapped to FFT bins once per stream. Beat detection compares bass energy to a slow running average of itself, so it works on a quiet podcast and a loud track without a sensitivity slider.

**Correctness details that only show up under scrutiny:**
- **Clocks that are integrated.** Orbits used to be computed as time × speed, so nudging the speed slider after a minute threw every particle to a new place. The field now accumulates its own time and orbital phase, and a slider changes only what happens next.
- **Film grain.** Grain and dither are applied after the sRGB encode, where equal steps look equal. Added to linear values, grain turned into blocky noise in the shadows. The dither, one 8-bit step, keeps wide glows from showing rings.
- **Draw-call counter.** `EffectComposer` renders once per pass, and `renderer.info` resets on each render, so the naive draw-call readout showed only the last one. The render loop now owns the reset.
- **Point size.** Point size comes from the projection matrix and the drawing-buffer height, so perspective scaling tracks the field of view and the window size.

The in-app **Build** panel (`B`) and **Stats** readout (`P`, which shows GPU time and draw calls) present the same material to visitors who never open the source.

---

## Reliability

| Layer | What runs | Where |
| :--- | :--- | :--- |
| **Static audit** | 13 checks, including: JS syntax, module graph (imports resolve to real exports), every `getElementById` target exists, the vendored Three.js files match their import-map hashes and the npm release, strict-CSP hash of the import map, topology bindings, every spec file runs in CI, and every deployed reference exists and is not excluded from the deploy | `npm run test:static` |
| **Unit** | 243 tests on the pure logic modules (hand classifier, state machine and controls, audio DSP, device tiering, quality governor, morph timing, interface stage, palettes, Lorenz integration, share links, maths), with coverage thresholds enforced: 100 % lines, 96.6 % branches, 100 % functions | `npm run test:unit` |
| **Browser** | 140 Playwright tests on headless Chromium with SwiftShader: real camera pipeline with a fake device, playing by hand frame by frame, shader compilation, checks that each shape at the largest tier is neither washed out nor grey, that the black hole has a dark shadow, a lensed arc and a brighter approaching side, modal focus traps, keyboard map, layout from phone to desktop, stalled and failed downloads, first-run flow, tab-hide teardown, and the full app under the production CSP | `npm run test:e2e` |

CI runs the audit and unit tests first, then the browser suites in parallel. Writing the unit layer found real bugs, each now pinned by a regression test:

- **The 110,000-particle tier was unreachable in every Chromium browser.** Chrome caps `navigator.deviceMemory` at 8, and the tier check required more than 8.
- **Every Firefox and Safari visitor was classed as low-end.** Those browsers hide `deviceMemory`, and the missing value defaulted to 4 GB.
- **Every Linux desktop with an Intel or AMD GPU got the lowest tier.** The software-renderer pattern matched "Mesa", the standard Linux driver stack.
- **At 8 readings a second, a single misread frame could trigger a gesture.** The fix is described in the engineering notes above.
- **Shared links without a topology reset the scene to the first shape.** `Number(null)` is 0, which passed the range check.

[VALIDATION.md](./VALIDATION.md) has the details.

---

## Run it locally

No build step and no runtime dependencies. Any static file server works:

```bash
git clone https://github.com/Ibrahim-Salman19/quantum-singularity.git
cd quantum-singularity
npm start                       # python3 -m http.server 8080 → http://localhost:8080
```

To run the tests (Node ≥ 22.8):

```bash
npm ci
npx playwright install chromium
npm test                        # static audit + unit tests + browser suite
npm run test:unit               # fast: logic only, with coverage
```

**Quality override.** Add `?quality=minimal|low|medium|high` to the URL to pin a tier and disable adaptive quality. This is useful on a weak machine, or to see the full 110,000-particle field on a strong one.

**Share a scene.** Press `C` to copy a link that restores the current shape, palette and slider values, or `S` to save a PNG of the view.

**Update Three.js.** `npm install --save-dev --save-exact three@<version> && npm run vendor` copies the files the site uses into `vendor/` and rewrites the import map, its hashes and the CSP. `npm run test:static` checks the result.

<details>
<summary><b>Project structure</b></summary>

```
index.html                 markup, import map (SRI-pinned), metadata
src/
  main.js                  app wiring: renderer, UI, camera/mic lifecycles, render loop
  boot.js                  tells the visitor when loading stalls or fails
  styles.css
  core/math.js             frame-rate-independent easing, One-Euro filter, seeded LCG
  core/device-profile.js   GPU/device classification → quality tier and budgets
  core/quality-governor.js when to trade resolution for frame rate, and when not to
  core/shape-morph.js      which two shapes are on screen and how far between them
  core/stage.js            when the panels wait, show and step back
  core/gaussian.js         blur weights, two texels per read
  gesture/engine.js        runs MediaPipe in a worker, or on the page where that fails
  gesture/worker.js        the worker itself
  gesture/recognizer.js    opens and calls the recognizer; shared by both
  gesture/delegate-trial.js times the CPU and the GPU on this device and keeps the faster
  gesture/classifier.js    which fingers are straight, and which gesture that makes
  gesture/attention.js     skips a resting hand so the raised one is found
  gesture/state-machine.js EMA + hysteresis gesture debouncer
  gesture/controls.js      hand to screen, smoothing, and holding a value until the hand moves
  audio/dsp.js             FFT band mapping, band levels, onset detection
  state/share-link.js      URL-hash scene serialisation and validation
  render/palettes.js       five-stop colour ramps and the sRGB to linear conversion
  render/lorenz.js         Runge-Kutta orbits, stored in a texture at start-up
  render/bloom.js          the glow: bright pass and five blurs
  render/shaders/          particles, gravitational lens, stars, nebula, bloom, final pass (GLSL)
vendor/three-0.185.1/      the 9 Three.js files the site loads, unmodified (npm run vendor)
tests/
  unit/                    node --test suites for every src/ logic module
  fixtures/hand-poses.mjs  synthetic 21-landmark hand poses
  *.spec.ts                Playwright browser suites
scripts/
  static_audit.js          pre-test static checks
  vendor-three.mjs         copies Three.js from node_modules and pins its hashes
  capture-media.mjs        regenerates the README media deterministically
vercel.json                security headers (CSP, HSTS, Permissions-Policy)
```

Every module in `src/` except `main.js` and two short browser scripts (`boot.js`, `fonts.js`) is pure, with no DOM access and no Three.js dependency, so the logic that matters is tested directly in Node rather than through a browser.
</details>

---

## Privacy, security and accessibility

- **Privacy.** Camera and microphone are requested only on an explicit click, the camera before the ML model downloads, so declining costs nothing. Frames and audio are processed locally. Both streams stop when the tab is hidden and resume only if they were on. The app sets no cookies and runs no analytics (the in-app note discloses that the MediaPipe library may send non-image usage metrics).
- **Network.** Until you enable the camera, the page contacts only its own origin and Google Fonts. Enabling the camera downloads MediaPipe from a pinned CDN version (its module is checked against a `sha384` hash; the WASM files it then loads are not) and the gesture model from Google's model storage, which is validated by its file signature and cached.
- **Headers.** A strict Content-Security-Policy (the single inline script, the import map, is allowed by its SHA-256), HSTS, `nosniff`, `X-Frame-Options: DENY` and a Permissions-Policy limiting camera and microphone to this origin.
- **Accessibility.** Everything is reachable from the keyboard. Modals trap and restore focus with an `inert` background. The app respects `prefers-reduced-motion` (no auto-rotation, no beat flash, slowest starting speed) and `prefers-reduced-transparency`. Beat flashes are limited to three per second for everyone (WCAG 2.3.1), and interface text is at least 10 px on every screen.
- **Resilience.** The app degrades gracefully without WebGL 2 or float render targets, or with a GPU timer, a CDN, a camera, the clipboard or `localStorage` missing. A stalled or failed download shows a message instead of a dead page. The app also survives WebGL context loss and restore.

**Requirements:** a browser with WebGL 2 and import maps (any current Chrome, Edge, Firefox or Safari). Hand tracking needs a webcam, and hardware acceleration is strongly recommended. The CI suite runs on Chromium; Firefox 162 and WebKitGTK 2.52 were checked by hand (see [VALIDATION.md](./VALIDATION.md)).

---

## Keyboard

| Key | Action | Key | Action |
| :--- | :--- | :--- | :--- |
| `1`-`6` | Switch topology | `F` | Focus mode |
| `H` | Guide | `B` | Build notes |
| `P` | Performance stats | `C` | Copy share link |
| `S` | Save a PNG | `Space` | Pause |
| `R` | Reset controls and view | `Esc` | Close panel |

Drag to turn the view, scroll or pinch to zoom, double-click to return to the default distance. Pause, Copy link, Save image and Reset are also buttons at the top of the control panel.

---

## License

[MIT](./LICENSE) © Ibrahim Salman. Built with [Three.js](https://threejs.org/) and [MediaPipe](https://ai.google.dev/edge/mediapipe/solutions/vision/gesture_recognizer).

<sub>Machine-readable summaries for AI agents: [`llms.txt`](https://quantumsingularity.vercel.app/llms.txt) · [`llms-full.txt`](https://quantumsingularity.vercel.app/llms-full.txt)</sub>

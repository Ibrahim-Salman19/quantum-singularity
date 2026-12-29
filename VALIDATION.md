# Quantum Singularity: Validation Report

**Version** 6.0.0 plus the unreleased changes in [CHANGELOG.md](./CHANGELOG.md) · **Date** 2026-12-28

**Environment**
- Node 22
- Playwright headless Chromium
- SwiftShader software rendering (no GPU passthrough)

Every number in this report was produced by the commands shown. Performance figures that cannot be measured without real GPU hardware are not claimed; see [§7](#7-what-automation-cannot-cover).

| Layer | Command | Result |
| :--- | :--- | :--- |
| Static audit | `npm run test:static` | 13 / 13 checks pass |
| Unit | `npm run test:unit` | 243 / 243 pass; 100 % lines, 96.69 % branches, 100 % functions |
| Browser | `npm run test:e2e` | 140 / 140 pass |

CI (`.github/workflows/ci.yml`) runs the audit and the unit layer in parallel. Both gate two browser jobs: `test:fast` (logic, DOM, layout, loading, onboarding) and `test:gpu` (WebGL, controls, camera, audio, CSP, exposure). Together the jobs cover all 20 spec files, and the audit fails if a new one is left out.

---

## 1. Static audit

`scripts/static_audit.js` has no dependencies and runs in under a second. Each check exists because the bug it catches either happened or would fail silently in production.

| Check | What it catches |
| :--- | :--- |
| Module entry points | an inline module script reappearing, or a missing `src/main.js` / `src/styles.css` |
| JavaScript syntax | `node --check` on every source, script and unit-test file |
| Module graph | a relative import that does not resolve, or a named import the target does not export (in the browser, a SyntaxError that blanks the page) |
| Unique DOM IDs | duplicate `id` attributes |
| `getElementById` targets | code looking up an element that `index.html` does not contain |
| Library integrity | a vendored Three.js file that does not match its import-map hash or the installed npm release; a file anywhere in the import graph without a hash; a preload whose hash differs from the import map (the browser would download the file twice); version drift between MediaPipe mirrors |
| Compact layout breakpoints | `main.js` and `styles.css` disagreeing about when the control panel becomes a drawer or a sheet |
| Test wiring | a spec file that no CI job runs; documents that disagree about how many tests there are |
| Topology consistency | the slider range, keys `1`-`6`, `SHAPE_INFO`, the shader clamp and share-link validation disagreeing about how many topologies exist |
| Deploy set | a file the site or `llms.txt` links to that is missing or excluded by `.vercelignore` |
| `vercel.json` headers | CSP, HSTS, `nosniff` or Permissions-Policy missing |
| Strict CSP | `'unsafe-inline'` / `'unsafe-eval'` in `script-src`; an inline script whose SHA-256 is not in the policy; inline `on*=` handlers; `javascript:` URLs |
| Crawler and PWA files | `robots.txt`, the sitemap, the manifest or its icons missing |

---

## 2. Unit tests

`node --test` with the built-in coverage reporter, run directly on the `src/` modules. No bundler, transpiler or browser is involved. CI fails if coverage drops below 95 % lines, 85 % branches or 95 % functions.

| Module | Lines | Branches | Functions |
| :--- | ---: | ---: | ---: |
| `audio/dsp.js` | 100.00 | 90.00 | 100.00 |
| `core/device-profile.js` | 100.00 | 98.82 | 100.00 |
| `core/math.js` | 100.00 | 96.30 | 100.00 |
| `core/quality-governor.js` | 100.00 | 98.18 | 100.00 |
| `core/shape-morph.js` | 100.00 | 95.65 | 100.00 |
| `core/stage.js` | 100.00 | 100.00 | 100.00 |
| `core/gaussian.js` | 100.00 | 100.00 | 100.00 |
| `gesture/attention.js` | 100.00 | 100.00 | 100.00 |
| `gesture/classifier.js` | 100.00 | 91.25 | 100.00 |
| `gesture/controls.js` | 100.00 | 100.00 | 100.00 |
| `gesture/delegate-trial.js` | 100.00 | 100.00 | 100.00 |
| `gesture/recognizer.js` | 100.00 | 94.29 | 100.00 |
| `gesture/state-machine.js` | 100.00 | 95.00 | 100.00 |
| `render/lorenz.js` | 100.00 | 100.00 | 100.00 |
| `render/palettes.js` | 100.00 | 100.00 | 100.00 |
| `state/share-link.js` | 100.00 | 100.00 | 100.00 |
| **All logic modules** | **100.00** | **96.69** | **100.00** |

Unit coverage measures the DOM-free modules. `src/main.js` (renderer, UI and device lifecycles), `gesture/engine.js` and its worker, and the GLSL are exercised by the browser layer instead.

---

## 3. Browser tests

140 Playwright tests across 20 files, on headless Chromium. The camera tests use Chromium's fake video device, and the WebGL tests use SwiftShader.

| File | Tests | Covers |
| :--- | ---: | :--- |
| `gesture-recognition.spec.ts` | 23 | shape classifier per pose, scale invariance, malformed input, temporal activation / spike / release / switch, frame-rate independence, what the trained classifier may add, hand-to-screen mapping |
| `audio-reactivity.spec.ts` | 9 | idle UI, band-bin mapping, onset firing and cooldown, enable/disable round trip, stale-session race |
| `engineering-panel.spec.ts` | 9 | focus trap, `inert` background, mutual exclusion with the guide, live stats, GPU / draw-call readout, multi-pass draw-call counting |
| `controls.spec.ts` | 8 | zoom that stays where it was put, shortcuts after a slider was used, action buttons, pause and redraw, saved pictures, reduced motion |
| `url-state.spec.ts` | 8 | share-link round trip, clamping, `C` to copy, a blocked clipboard, a link opened in a tab that already shows the site, malformed hashes |
| `gesture-state.spec.ts` | 9 | status badges and camera-toggle state; playing by hand, frame by frame: the ring is where the finger is, showing a palm or a V changes nothing until it moves, losing the hand for a moment changes nothing, one stray frame is not a gesture, a resting hand is not a command |
| `onboarding.spec.ts` | 10 | the field opens before the panels; they step back when idle and return at the first move or key, never under reduced motion; the welcome card appears without taking focus, each choice or turning the view dismisses it for good, and returning visitors are not greeted |
| `topologies.spec.ts` | 6 | six topologies, morph tweens, UI sync, keys `1`-`6` |
| `audio-bands-4.spec.ts` | 5 | four-band split, clamping, zero-allocation output |
| `dom.spec.ts` | 5 | header, HUD, presets, palettes, guide |
| `layout.spec.ts` | 9 | controls reachable, no overlapping panels and no text under 10 px, from 375 px phones to 1600 px desktops, including tablets and window resizing; the same with the camera on, on a phone, a phone on its side and a laptop; the guide's buttons in view without scrolling |
| `boot.spec.ts` | 4 | boots with every other host unreachable, contacts only font hosts before the camera is enabled, reports stalled and failed downloads |
| `visibility-suspend.spec.ts` | 4 | camera and microphone teardown on tab hide, including while they are still starting, and restore |
| `accessibility.spec.ts` | 3 | keyboard shortcuts, ARIA state, guide overlay |
| `webgl.spec.ts` | 3 | WebGL 2 context, FPS HUD, focus mode |
| `camera-pipeline.spec.ts` | 4 | full camera enable: model download and validation, WASM init, status and toggle round trip, start from the second CDN mirror when the first is down, start on the page when the worker cannot |
| `hand-gesture.spec.ts` | 1 | a photo of a V sign on the fake camera is recognised as a V sign, by the worker, under the production headers |
| `shader-compile.spec.ts` | 1 | every shader compiles and links under WebGL 2 |
| `csp.spec.ts` | 1 | the app boots under the exact production headers with zero `securitypolicyviolation` events |
| `exposure.spec.ts` | 13 | each of the six shapes at the 110K tier: under 2 % near-white pixels, over 40 % dark, over 2 % lit, coloured rather than grey; the black hole has a dark shadow, a lensed arc above it and a brighter approaching side; the pointer moves the field; the shape fits across a phone; the same picture when GLSL's undefined cases return NaN; glow without float buffers; equal glow width at 1x and 2x; the same picture with and without thinning |

**Refactor parity (6.0.0).** The full suite was run on the original single-file app (`ae65666`) and on this branch on the same machine:
- Original: 83 / 83 passed, 24.8 min.
- This branch: 89 / 89 passed, 23.7 min. `csp.spec.ts` was added while that run was in progress and passed on its own. After the final font-loading change, the CSP, onboarding, accessibility and DOM specs were run again; all 15 passed.

The seven new tests are the onboarding and CSP specs.

**Negative control.** To check that `csp.spec.ts` can fail, one character of the import-map hash in `vercel.json` was corrupted. The test then failed with a `script-src` violation, as it should.

`exposure.spec.ts` renders with the clock paused at a fixed simulated moment, so the picture does not depend on how fast the machine is. On the black hole it measures luminance at four places:

| Place | Luminance | Test requires |
| :--- | ---: | :--- |
| Inside the shadow | 0.072 | under 0.08 |
| Lensed arc above it | 0.417 | over three times the shadow |
| Disk, side turning away | 0.369 | |
| Disk, side turning toward the viewer | 0.750 | over 1.15 times the side turning away |

### Hand gestures on photographs

Synthetic hands agree with whoever drew them, so the classifier was also measured on photographs: the [HaGRID 30k sample](https://huggingface.co/datasets/cj-mills/hagrid-sample-30k-384p) (CC BY-SA 4.0), run through the same MediaPipe model the site loads. The limits in `classifier.js` were set on some of its photographs and the result measured on others. The photographs are not in this repository, and this is not part of CI.

The test below is the last and strictest: 2,880 photographs of 2,333 people, none of whom is in any photograph used before, evaluated once after the classifier was finished. The rule for a clear palm described under Raising a hand was added later; without it the figures were 93.6 % and 1.1 %.

| Photographs of new people, 160 hands each | Before | Now |
| :--- | ---: | ---: |
| Point | 91 % | 94 % |
| Open palm, fingers apart | 93 % | 98 % |
| Open palm, fingers together | 79 % | 95 % |
| Open palm, back of the hand | 32 % | 90 % |
| V sign | 86 % | 89 % |
| V sign, back of the hand | 13 % | 96 % |
| **Right gesture, all 960 hands** | **65.6 %** | **93.5 %** |
| Right gesture, only the hands MediaPipe finds | 69.6 % of 905 | 98.0 % of 916 |
| Some gesture seen in another hand shape (lower is better) | 1.5 % of 1,637 | 1.0 % of 1,663 |

What this does and does not say:
- An earlier test on 2,880 other photographs, of which 1,632 show people who are also in the tuning set, gave lower figures: 89.6 % of 960 hands (62.6 % before) and 2.9 % of 1,613 other shapes (2.3 % before). It was looked at several times during the work. Expect something between the two.
- Most of what is still wrong is a hand that was never found, and that is mostly distance. Among hands that take up at least 11 % of the picture's longer side, which a hand held up to a phone or laptop does, 96 % get the right gesture; among smaller ones 74 %. After six seconds without a hand the site says so. Searching the picture in enlarged parts recovers about half of the hands missed, but it also finds hands on faces, so it is not done.
- The shape most often mistaken is three raised fingers in which the model draws a fourth: 5.5 % read as a palm. On the page such a reading must also repeat before anything happens.
- Asking for a clearer shape before a gesture may start looked free on 7,200 tuning photographs: a quarter fewer mistakes and no gesture lost. On the new people it lost three gestures for two mistakes, so it is asked only of a palm, where it matters in motion.
- Of 223 photographs with a second hand, the model reported the wrong one in 60. Covering the resting hand recovered 48 of the 62 cases tried.

The whole page was tried on 62 photographs of the earlier test in which MediaPipe finds one hand, each shown to it as a camera picture for two seconds (software rendering, no GPU). Both versions ran twice, taking turns:

| | Before | Now |
| :--- | ---: | ---: |
| Gestures recognised | 40 and 39 of 50 | 48 and 48 of 50 |
| Other hand shapes taken for one | 0 of 12 | 0 of 12 |
| Median time from picture to response | 326 and 276 ms | 213 and 209 ms |
| Field frame rate with the camera on | 36 FPS | 53 and 60 FPS |

**Moving hands.** The same page was shown hands that move: photographs of the earlier test drawn along a path at 30 pictures a second, blurred as by an exposure of 1/30 s. 12 palms and 12 V signs went along their path twice, for six seconds and again at double speed, and none of the 48 runs dropped the gesture. Of 12 pointing hands one was misread for much of the time, because the model drew a second raised finger.

A pointing ring has to keep up with the finger. Camera and model take about 110 ms here, which nothing on the page can remove; smoothing and waiting for the next reading added as much again. `createPointer()` in `gesture/controls.js` now carries the point forward along its measured speed. Its values were fitted to recordings of 10 other hands. 12 hands, on a 360 x 702 screen, with about 13 readings a second:

| | Smoothing only | Now |
| :--- | ---: | ---: |
| Time to come to rest after a 0.45 s reach, median (90th percentile) | 165 (209) ms | 69 (125) ms |
| Distance from the finger during a reach, median | 69 px | 52 px |
| Run past the target, median (90th percentile) | 0 (0) px | 0 (9) px |
| Wander while the hand rests | 0.2 px | 0.2 px |

**Raising a hand.** A hand coming up into view is blurred, and in a blur the model draws fingers that are not raised. Three fingers or an OK sign then started a palm, which could hold on for up to two seconds. A palm now has to be plain in each reading that starts one (`PALM_CLEAR`). Hands were moved into view in 0.6 and 0.3 s, held for 1.1 s and moved away; the readings were recorded once and run through both rules:

| | Before | Now |
| :--- | ---: | ---: |
| Gesture started by another hand shape, 66 hands used to choose the rule, twice each | 8 of 132 | 0 of 132 |
| The same, 66 hands of new people | 7 of 132 | 3 of 132 |
| Time from the hand stopping to the palm, new people, median (90th percentile) | 144 (203) ms | 150 (246) ms |
| Gestures missed, new people | 1 of 96 | 1 of 96 |

Making every gesture wait until the hand slows down was tried first. It left 3 of 132 and, on new people, 2 of 132, but made every gesture 40 to 55 ms later, so it was not kept.

A photograph moved by a program does not tremble or turn like a hand. This shows that the gesture survives movement and blur and what the delay is, not how it feels.

### Other browser engines

Checked by hand on 2026-12-27, not in CI. Both ran on a virtual display with Mesa's software driver (llvmpipe), so their shaders went through a different compiler from the one CI uses.

| Engine | Result |
| :--- | :--- |
| Firefox 162.0.2 (Linux) | starts without errors; all six shapes, the pointer and the stage work; the 110K tier matches Chromium by eye |
| WebKitGTK 2.52.6 (Linux; Safari's engine, not Safari itself) | the same, except that the pointer was not tried |

Camera, microphone and speed on a real GPU were not checked in either.

---

## 4. Bugs the tests found

Each is pinned by a test marked `REGRESSION` (unit) or by the browser test named here.

| Bug | Impact | Root cause |
| :--- | :--- | :--- |
| High tier unreachable on Chromium | no Chrome or Edge user ever got the 110K-particle tier | `navigator.deviceMemory` is capped at 8, and the check was `memory <= 8 → not high` |
| Firefox / Safari forced low | every Firefox and Safari visitor got the low tier | `deviceMemory` is hidden there; the fallback was 4 GB |
| Linux GPUs treated as software | Intel/AMD desktops on Linux got the minimal tier | "Mesa", the standard Linux driver stack, was in the software-renderer pattern |
| Single-frame gesture confirm | at 8-9 Hz inference one misread frame triggered a gesture | one 125 ms sample exceeded the 85 ms confirmation window; contributions are now capped at 0.75 × the window |
| Share link resets topology | links without `t` always opened the first shape | `Number(null) === 0` passed the range check |
| Docs 404 in production | every markdown link in `llms.txt` and the sitemap returned 404 | `.vercelignore` excluded `*.md` (caught by the deploy-set audit) |
| Higher tiers washed out to white | every visitor above the minimal tier saw a flat white disk instead of the accretion structure | additive particles summed far past display white on half-float targets, and coverage grew with the particle count. First fixed with 8-bit targets, now with light-conserving sprites and a tone map that keeps hue; pinned by `exposure.spec.ts` |
| White screen on strict graphics drivers | four of the six shapes would have been a white rectangle. Never released: it came with the HDR rebuild and was found before merging | `pow()` of a slightly negative number is undefined in GLSL. The renderers used here return 0, others may return NaN, and the bloom blur spreads one NaN over the frame. `exposure.spec.ts` now draws every shape with maths that returns NaN there and lets `sin` and `cos` overshoot |
| No glow without float render targets | the glow was missing and every frame logged GL errors on devices that cannot render to float buffers | the bloom pass allocates half-float targets whatever the device can do |
| Glow width depended on the screen | half as wide on a 2x screen, and saved images did not match the screen | the blurs were sized in device pixels |
| The pointer did almost nothing | the main way to interact moved particles by 0.6 units at most, on a field about 200 across | the pull was divided by the squared distance to a point in space, which few particles are near; it is now a vortex along the line of sight, pinned by `exposure.spec.ts` |
| Sliders made the field jump | after a minute, a small change of speed threw every particle somewhere else | positions were computed from time × speed instead of accumulating |
| Dead page when a CDN stalled | no controls worked and nothing said why | Three.js came from a CDN and the page had no timeout; it is now vendored, and `boot.spec.ts` covers stalled and failed downloads |
| Tablets had no controls | on an iPad Pro or Galaxy Tab neither the control panel nor the button that opens it was shown | the script tested for a touch screen, the stylesheet for a narrow one |
| Gestures missed or late | 30 % of the gestures in photographs were not recognised, most of them shown from the back or with the fingers together | the trained classifier had the majority vote and answers "None" for those; the shape classifier also took y to grow upwards, and the synthetic test hands shared the mistake |
| Showing a hand changed the scene | raising a palm jumped the zoom and raising a V set the turbulence, before the hand had moved | position was mapped to value directly; both now take hold of the current value |
| Hand tracking stole frames | the picture stopped for every camera reading | the recognizer ran on the page; it now runs in a worker |
| Phones never got sharper | a 2x phone holding 60 FPS stayed at 1.15x at every quality step | the tier's cap was applied after the quality step instead of before it |
| Quality stuck at the lowest step | under a 30 FPS cap the governor dropped to minimum resolution and stayed there | it assumed a low frame rate always means a slow GPU; pinned in `quality-governor.test.js` |
| More than three flashes a second | beats could flash most of the screen up to 7 times a second, above the WCAG 2.3.1 limit | the onset cooldown was 140 ms |
| CDN mirror never used | when jsdelivr failed on the MediaPipe runtime the camera did not start, although an unpkg fallback was in place | the fallback wrapped a call that only builds file names; the download happens later |
| Camera live in a hidden tab | hiding the tab while the camera was starting left it running unseen | only an input that had finished starting was stopped |
| Saving pictures killed the page | the 16th saved picture blanked the field for good, and pictures did not match the screen | each one opened its own WebGL context, and browsers drop the oldest of 16 |
| Zoom sprang back | scrolling or pinching never lasted | the camera easing pulled every distance back to the default |
| Shortcuts stopped working | no shortcut worked after a slider was used | sliders keep focus and were treated as text fields |
| "Link copied!" when nothing was copied | the message appeared even if the browser refused | the rejected clipboard write was ignored |
| Shared link ignored | opening one in a tab that already shows the site did nothing | the hash was read only at startup |
| Blank field after a resize | resizing the window while paused cleared the picture | no frame was drawn until the visitor resumed |
| Flaky camera tests | two specs occasionally waited out their full timeout | they raced the first-run guide's timer (fixed in `camera-pipeline` and `visibility-suspend`) |

Earlier releases' suites caught three more, still covered:
- a guaranteed `ReferenceError` on camera teardown
- an unreachable gesture-release path
- a flickering challenger blocking release

They also caught a draw-call counter reporting only the final composer pass (next section).

---

## 5. Profiling correctness

`EffectComposer` calls `renderer.render()` once per pass, and `WebGLRenderer.info` resets at the start of each call. So after `composer.render()`, `info.render.calls` reflected only the final pass and reported **1** draw call per frame. `autoReset` is now disabled, with one manual reset per frame, so the HUD reports the true per-frame total across all passes. `engineering-panel.spec.ts` asserts it.

GPU time uses `EXT_disjoint_timer_query_webgl2` with a pipelined query pool: a query issued on frame *N* is read on *N+1* or *N+2*, never awaited synchronously, because a blocking read would stall the GPU it is measuring. Disjoint results are discarded. Without the extension, as under SwiftShader in CI, the HUD falls back to draw calls only, and the suite verifies that path.

---

## 6. Lighthouse

Measured on v5.2 (2026-08-10) with the Lighthouse CLI (desktop preset) on `google-chrome-stable`:

| Category | Score |
| :--- | :--- |
| Accessibility | 100 |
| Best Practices | 100 |
| SEO | 100 |
| Performance | 39-44 (SwiftShader-bound, not representative) |

The Performance score is not meaningful here. With no GPU, SwiftShader compiles shaders and rasterises 100K particles on the CPU. That produced 14-15 s of Total Blocking Time, and back-to-back runs swung by 5 points with no code change. It needs re-measuring on real hardware.

Findings handled:
- **Render-blocking web fonts (fixed).** The Google Fonts stylesheet loads with `media="print"` and is switched to `all` when it arrives, so it never blocks first paint. The switch is in `src/fonts.js` rather than an inline `onload`, because the strict CSP forbids inline handlers.
- **Minify / unused JavaScript (declined).** The source is served as readable native modules with no build step, so a reviewer can read exactly what runs. The unused-JS figure comes from loading the complete Three.js and MediaPipe builds.
- **`color-contrast` on `#modal-launch` (false positive, verified).** Lighthouse reported 1.02:1. `getComputedStyle` showed the button's real colours are `rgb(11, 21, 18)` on `rgb(143, 203, 184)`, which is 10.09:1, above AAA. The audit had sampled the page background (`--bg`) instead of the button's own fill.

---

## 7. What automation cannot cover

The suites use fake media devices and a software rasteriser. Checking on a real device needs about 90 seconds on the deployed HTTPS site.

**Camera**
1. Click **Enable camera**. The permission prompt appears before any model download starts.
2. Point. The ring follows the fingertip smoothly into all four corners, and the field winds up around it.
3. Show an open palm. Nothing changes until it moves; then toward the camera flies in and away flies out.
4. Make a V sign and slide it left and right. Chaos starts from its current value and follows.
   Try each of these with the back of the hand as well, and with the other hand resting in view.
5. Click **Disable camera**. The hardware camera light turns off and the status reads "Camera off".

**Microphone**

6. Click **Enable microphone**. The status reads "Listening".
7. Play music with strong bass. The field swells on the beat.
8. Make a high-frequency sound (hi-hat, "sss"). The curl turbulence sharpens.
9. Click **Disable microphone**. The mic indicator clears, and reactivity decays smoothly to rest instead of snapping.

**Profiling**

10. Press `P`. On hardware with `EXT_disjoint_timer_query_webgl2`, a real GPU time in milliseconds appears, and it responds to the Bloom and Particle Scale sliders. It should also come back after a WebGL context loss (`WEBGL_lose_context` in the console); SwiftShader has no timer, so this has not been tested.

---

## 8. Reproducing

```bash
npm ci && npx playwright install chromium
npm run test:static   # under 1 s
npm run test:unit     # about 1 s
npm run test:e2e      # about 25 min under SwiftShader on one worker
```

import { test, expect } from '@playwright/test';
import { POSES, makeHand } from './fixtures/hand-poses.mjs';

/**
 * Exercises the gesture recognition pipeline directly through `window.__qsGesture`.
 *
 * These are the tests that matter most for this project: the classifier is pure,
 * deterministic maths, but it is the only subsystem that cannot be driven through
 * the UI without a physical hand in front of a physical camera.
 */

async function boot(page) {
  // Full-app boots are heavy under software rasterisation; give each test a
  // generous budget so a slow CI runner surfaces real failures, not timeouts.
  test.setTimeout(120000);
  await page.addInitScript(() => {
    try { localStorage.setItem('qs_guide_dismissed_v4', '1'); } catch (e) {}
  });
  await page.goto('/');
  await page.waitForFunction(() => window.__qsReady === true, null, { timeout: 45000 });
}

/** Score a pose through geometry only (no neural classifier available offline). */
async function geom(page, pose) {
  return page.evaluate(
    ({ normalized, world }) => window.__qsGesture.geometryGestureScores(normalized, world),
    pose
  );
}

test.describe('Gesture geometry classifier', () => {
  test.beforeEach(async ({ page }) => boot(page));

  test('open palm scores highest for Open_Palm', async ({ page }) => {
    const s = await geom(page, POSES.openPalm());
    expect(s.Open_Palm).toBeGreaterThan(0.80);
    expect(s.Open_Palm).toBeGreaterThan(s.Pointing_Up);
    expect(s.Open_Palm).toBeGreaterThan(s.Victory);
  });

  test('pointing index scores highest for Pointing_Up', async ({ page }) => {
    const s = await geom(page, POSES.point());
    expect(s.Pointing_Up).toBeGreaterThan(0.70);
    expect(s.Pointing_Up).toBeGreaterThan(s.Open_Palm);
    expect(s.Pointing_Up).toBeGreaterThan(s.Victory);
  });

  test('victory sign scores highest for Victory', async ({ page }) => {
    const s = await geom(page, POSES.victory());
    expect(s.Victory).toBeGreaterThan(0.70);
    expect(s.Victory).toBeGreaterThan(s.Open_Palm);
    expect(s.Victory).toBeGreaterThan(s.Pointing_Up);
  });

  test('closed fist matches no gesture', async ({ page }) => {
    const s = await geom(page, POSES.fist());
    expect(s.Open_Palm).toBeLessThan(0.45);
    expect(s.Victory).toBeLessThan(0.60);
  });

  test('two fingers held together count as a V as well', async ({ page }) => {
    // Half of the people asked for two raised fingers hold them together (VALIDATION.md).
    expect((await geom(page, POSES.twoTogether())).Victory).toBeGreaterThan(0.9);
  });

  test('open palm and victory are clearly separated, not near-ties', async ({ page }) => {
    const palm = await geom(page, POSES.openPalm());
    const vic = await geom(page, POSES.victory());
    // Each pose must beat the other gesture by a comfortable margin, otherwise the
    // hysteresis thresholds sit inside the noise band.
    expect(palm.Open_Palm - palm.Victory).toBeGreaterThan(0.15);
    expect(vic.Victory - vic.Open_Palm).toBeGreaterThan(0.15);
  });

  test('pointing sideways is as good as pointing up', async ({ page }) => {
    // It is how a hand reaches the left and right of the screen.
    const pose = { thumb: 0.75, index: 0, middle: 1, ring: 1, pinky: 1 };
    const up = await geom(page, makeHand(pose));
    const sideways = await geom(page, makeHand({ ...pose, tilt: Math.PI / 2 }));
    expect(Math.abs(sideways.Pointing_Up - up.Pointing_Up)).toBeLessThan(0.02);
  });

  test('scores are scale invariant (near vs far hand)', async ({ page }) => {
    const near = await geom(page, makeHand({ index: 0, middle: 1, ring: 1, pinky: 1, thumb: 0.75, scale: 1.5 }));
    const far  = await geom(page, makeHand({ index: 0, middle: 1, ring: 1, pinky: 1, thumb: 0.75, scale: 0.6 }));
    expect(Math.abs(near.Pointing_Up - far.Pointing_Up)).toBeLessThan(0.08);
  });

  test('handScale tracks distance monotonically for palm zoom', async ({ page }) => {
    const values = [];
    for (const scale of [0.6, 0.9, 1.2, 1.6]) {
      const s = await geom(page, makeHand({ spread: 0.55, scale }));
      values.push(s.handScale);
    }
    for (let i = 1; i < values.length; i++) {
      expect(values[i]).toBeGreaterThan(values[i - 1]);
    }
  });

  test('an open hand seen edge-on is not a palm', async ({ page }) => {
    const edgeOn = await geom(page, makeHand({ spread: 0.55, roll: Math.PI / 2 }));
    expect(edgeOn.Open_Palm).toBeLessThan(0.1);
  });

  test('malformed landmark input never throws or returns NaN', async ({ page }) => {
    const results = await page.evaluate(() => {
      const g = window.__qsGesture.geometryGestureScores;
      const cases = [
        [null, null],
        [[], []],
        [new Array(21).fill(null), null],
        [new Array(5).fill({ x: 0, y: 0, z: 0 }), null]
      ];
      return cases.map(([n, w]) => {
        try {
          const s = g(n, w);
          return Object.values(s).every(v => Number.isFinite(v)) ? 'finite' : 'NaN';
        } catch (e) { return 'threw: ' + e.message; }
      });
    });
    expect(results).toEqual(['finite', 'finite', 'finite', 'finite']);
  });
});

test.describe('Gesture temporal hysteresis', () => {
  test.beforeEach(async ({ page }) => boot(page));

  /** Feed a constant score vector for `ms` milliseconds of simulated time. */
  async function feed(page, scores, ms, stepMs = 40) {
    return page.evaluate(({ scores, ms, stepMs }) => {
      const g = window.__qsGesture;
      let t = performance.now();
      const end = t + ms;
      let last = null;
      while (t <= end) {
        last = g.updateGestureTemporal(scores, t);
        t += stepMs;
      }
      return last;
    }, { scores, ms, stepMs });
  }

  test('a sustained confident score activates', async ({ page }) => {
    await page.evaluate(() => window.__qsGesture.resetGestureTemporal());
    const r = await feed(page, { Pointing_Up: 0.95, Open_Palm: 0.1, Victory: 0.1 }, 400);
    expect(r.gesture).toBe('Pointing_Up');
  });

  test('a single-frame spike does not activate', async ({ page }) => {
    const r = await page.evaluate(() => {
      const g = window.__qsGesture;
      g.resetGestureTemporal();
      const t = performance.now();
      g.updateGestureTemporal({ Pointing_Up: 0, Open_Palm: 0, Victory: 0 }, t);
      // One noisy frame at full confidence, then back to nothing.
      g.updateGestureTemporal({ Pointing_Up: 1, Open_Palm: 0, Victory: 0 }, t + 40);
      return g.updateGestureTemporal({ Pointing_Up: 0, Open_Palm: 0, Victory: 0 }, t + 80);
    });
    expect(r.gesture).toBeNull();
  });

  test('an active gesture releases when its score collapses', async ({ page }) => {
    await page.evaluate(() => window.__qsGesture.resetGestureTemporal());
    const on = await feed(page, { Pointing_Up: 0.95, Open_Palm: 0.1, Victory: 0.1 }, 400);
    expect(on.gesture).toBe('Pointing_Up');
    const off = await feed(page, { Pointing_Up: 0, Open_Palm: 0, Victory: 0 }, 600);
    expect(off.gesture).toBeNull();
  });

  test('REGRESSION: a flickering challenger cannot block release', async ({ page }) => {
    // The old state machine evaluated release only in the `else` branch of the
    // switch test, so an oscillating challenger suppressed the release timer and a
    // dead gesture stayed active forever.
    const result = await page.evaluate(() => {
      const g = window.__qsGesture;
      g.resetGestureTemporal();
      let t = performance.now();
      for (let i = 0; i < 12; i++) {
        g.updateGestureTemporal({ Pointing_Up: 0.95, Open_Palm: 0, Victory: 0 }, t);
        t += 40;
      }
      if (g.state().active !== 'Pointing_Up') return { setup: false };
      // Incumbent collapses; a challenger flickers in and out of the switch band.
      for (let i = 0; i < 40; i++) {
        g.updateGestureTemporal(
          { Pointing_Up: 0, Open_Palm: i % 2 ? 0.98 : 0.2, Victory: 0 },
          t
        );
        t += 40;
      }
      return { setup: true, active: g.state().active };
    });
    expect(result.setup).toBe(true);
    // Must have moved on -- either released or switched. It must NOT still be the
    // collapsed original gesture.
    expect(result.active).not.toBe('Pointing_Up');
  });

  test('holds through a brief tracking dropout', async ({ page }) => {
    const active = await page.evaluate(() => {
      const g = window.__qsGesture;
      g.resetGestureTemporal();
      let t = performance.now();
      for (let i = 0; i < 12; i++) {
        g.updateGestureTemporal({ Pointing_Up: 0.95, Open_Palm: 0, Victory: 0 }, t);
        t += 40;
      }
      // Two dropped frames, as happens when the hand briefly leaves frame.
      g.updateGestureTemporal({ Pointing_Up: 0, Open_Palm: 0, Victory: 0 }, t); t += 40;
      g.updateGestureTemporal({ Pointing_Up: 0, Open_Palm: 0, Victory: 0 }, t); t += 40;
      g.updateGestureTemporal({ Pointing_Up: 0.95, Open_Palm: 0, Victory: 0 }, t);
      return g.state().active;
    });
    expect(active).toBe('Pointing_Up');
  });

  test('switching requires a clear margin over the incumbent', async ({ page }) => {
    const out = await page.evaluate(() => {
      const g = window.__qsGesture;
      g.resetGestureTemporal();
      let t = performance.now();
      for (let i = 0; i < 12; i++) {
        g.updateGestureTemporal({ Pointing_Up: 0.95, Open_Palm: 0, Victory: 0 }, t);
        t += 40;
      }
      // A marginally-better rival must not steal control.
      for (let i = 0; i < 12; i++) {
        g.updateGestureTemporal({ Pointing_Up: 0.90, Open_Palm: 0.93, Victory: 0 }, t);
        t += 40;
      }
      const afterWeak = g.state().active;
      // A decisively better rival must.
      for (let i = 0; i < 12; i++) {
        g.updateGestureTemporal({ Pointing_Up: 0.05, Open_Palm: 0.99, Victory: 0 }, t);
        t += 40;
      }
      return { afterWeak, afterStrong: g.state().active };
    });
    expect(out.afterWeak).toBe('Pointing_Up');
    expect(out.afterStrong).toBe('Open_Palm');
  });

  test('debounce timing is frame-rate independent', async ({ page }) => {
    // The same wall-clock duration must produce the same decision whether inference
    // runs at 12Hz or 30Hz. The old frame-counted logic varied by more than 2x.
    const out = await page.evaluate(() => {
      const g = window.__qsGesture;
      const run = (stepMs) => {
        g.resetGestureTemporal();
        let t = performance.now();
        const end = t + 300;
        while (t <= end) {
          g.updateGestureTemporal({ Pointing_Up: 0.95, Open_Palm: 0, Victory: 0 }, t);
          t += stepMs;
        }
        return g.state().active;
      };
      return { slow: run(83), fast: run(33) };
    });
    expect(out.slow).toBe('Pointing_Up');
    expect(out.fast).toBe('Pointing_Up');
  });
});

test.describe('Gesture fusion', () => {
  test.beforeEach(async ({ page }) => boot(page));

  test('a confident classifier prediction lifts a shape that is half there', async ({ page }) => {
    const { fused, activate } = await page.evaluate(() => ({
      fused: window.__qsGesture.fuseGestureScores(
        { Pointing_Up: 0.45, Open_Palm: 0.2, Victory: 0.2 },
        { Pointing_Up: 0.96, Open_Palm: 0.01, Victory: 0.01 }
      ),
      activate: window.__qsGesture.thresholds.GESTURE_ACTIVATE
    }));
    expect(fused.Pointing_Up).toBeGreaterThan(activate);
  });

  // MediaPipe's classifier answers None for most real poses, and giving that a vote hid
  // three gestures in ten (VALIDATION.md).
  test('None from the classifier does not hide a clear gesture', async ({ page }) => {
    const fused = await page.evaluate(() => window.__qsGesture.fuseGestureScores(
      { Pointing_Up: 0.90, Open_Palm: 0.2, Victory: 0.2 },
      window.__qsGesture.mediaPipeGestureScores([{ categoryName: 'None', score: 0.95 }])
    ));
    expect(fused.Pointing_Up).toBe(0.90);
  });

  test('prototype keys cannot pollute the classifier score map', async ({ page }) => {
    const ml = await page.evaluate(() => window.__qsGesture.mediaPipeGestureScores([
      { categoryName: 'constructor', score: 0.99 },
      { categoryName: 'Victory', score: 0.7 }
    ]));
    expect(ml.Victory).toBeCloseTo(0.7, 5);
    expect(Object.keys(ml).sort()).toEqual(['Open_Palm', 'Pointing_Up', 'Victory']);
  });
});

test.describe('Pointing at the screen', () => {
  test.beforeEach(async ({ page }) => boot(page));

  test('the same hand movement covers the same distance across and down, on any screen', async ({ page }) => {
    const ratios = await page.evaluate(() => {
      const g = window.__qsGesture;
      const { THREE } = g;
      g.setFrameAspect(4 / 3);
      return [16 / 9, 4 / 3, 9 / 19].map((viewAspect) => {
        const camera = new THREE.PerspectiveCamera(60, viewAspect, 0.5, 2000);
        camera.position.set(0, 0, 140);
        camera.updateMatrixWorld(true);
        const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
        const ray = new THREE.Raycaster();
        const project = (x, y) => {
          const v = new THREE.Vector2();
          g.handToScreen(x, y, v, viewAspect);
          ray.setFromCamera(v, camera);
          return ray.ray.intersectPlane(plane, new THREE.Vector3());
        };
        // One centimetre across is 3/4 as much of a 4:3 frame as one centimetre down.
        const c = project(0.5, 0.4), across = project(0.5 + 0.03, 0.4), down = project(0.5, 0.4 + 0.04);
        return Math.abs(across.x - c.x) / Math.abs(down.y - c.y);
      });
    });
    for (const ratio of ratios) expect(ratio).toBeCloseTo(1, 5);
  });

  test('a finger moved to the right of the person moves the field to the right', async ({ page }) => {
    const x = await page.evaluate(({ left, right }) => {
      const g = window.__qsGesture;
      const at = (lm) => {
        g.releaseGesture();
        g.applyGesture('Pointing_Up', lm, 1000, 0.2, 0.04);
        const { handWorldPos } = g.animationState();
        return new g.THREE.Vector3(handWorldPos.x, handWorldPos.y, handWorldPos.z).project(g.camera).x;
      };
      // The camera sees them mirrored: their right is the left of its picture.
      return { left: at(left), right: at(right) };
    }, {
      left: makeHand({ thumb: 0.75, middle: 1, ring: 1, pinky: 1, centerX: 0.7 }).normalized,
      right: makeHand({ thumb: 0.75, middle: 1, ring: 1, pinky: 1, centerX: 0.3 }).normalized
    });
    expect(x.right).toBeGreaterThan(0.2);
    expect(x.left).toBeLessThan(-0.2);
  });
});

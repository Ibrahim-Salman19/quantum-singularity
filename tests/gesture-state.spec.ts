import { test, expect } from '@playwright/test';
import { POSES, makeHand } from './fixtures/hand-poses.mjs';

test.describe('Gesture Engine & Neural Link Tests', () => {

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('qs_guide_dismissed_v4', '1');
    });
  });

  test('Neural status badge initializes cleanly in camera off state', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const statusEl = page.locator('#nstatus');
    await expect(statusEl).toBeVisible();
    await expect(statusEl).toContainText(/Camera off/i);
  });

  test('Camera toggle button triggers status update on click', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).__qsReady === true);
    const cameraBtn = page.locator('#camera-toggle');
    await cameraBtn.click();
    const statusEl = page.locator('#nstatus');
    await expect(statusEl).toBeVisible();
  });

  test('Non-pointing gestures smoothly decay hand influence', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).__qsReady === true);

    const decayState = await page.evaluate(({ pointLm, palmLm }) => {
      const g = (window as any).__qsGesture;
      for (let i = 0; i < 15; i++) {
        g.applyGesture('Pointing_Up', pointLm, performance.now() + i * 40, 0.4, 0.04);
      }
      const activeInfl = g.animationState().handInfl;

      for (let i = 0; i < 25; i++) {
        g.applyGesture('Open_Palm', palmLm, performance.now() + 1000 + i * 40, 0.4, 0.04);
      }
      const decayedInfl = g.animationState().handInfl;

      return { activeInfl, decayedInfl };
    }, { pointLm: POSES.point().normalized, palmLm: POSES.openPalm().normalized });

    expect(decayState.activeInfl).toBeGreaterThan(0.5);
    expect(decayState.decayedInfl).toBeLessThan(0.05);
  });
});

// Whole readings, as the engine delivers them, through everything that follows: scoring,
// confirmation, the field and what is shown on screen.
test.describe('Playing by hand', () => {
  test.beforeEach(async ({ page }) => {
    test.setTimeout(120000);
    await page.addInitScript(() => localStorage.setItem('qs_guide_dismissed_v4', '1'));
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).__qsReady === true, null, { timeout: 45000 });
  });

  /** Show the camera each hand in turn, one every 40 ms of its own clock; null is an empty frame. */
  const show = (page, hands: any[]) => page.evaluate((frames) => {
    const g = (window as any).__qsGesture;
    for (const hand of frames) {
      const now = (window as any).__handClock = ((window as any).__handClock ?? 1000) + 40;
      g.feed(hand
        ? { landmarks: [hand.normalized], worldLandmarks: [hand.world], gestures: [[]], timestamp: now }
        : { landmarks: [], worldLandmarks: [], gestures: [], timestamp: now }, now);
    }
    return { ...g.animationState(), active: g.state().active };
  }, hands);
  const hold = (hand, frames = 14) => Array(frames).fill(hand);
  const glide = (from, to, make, frames = 20) =>
    Array.from({ length: frames }, (_, i) => make(from + (to - from) * i / (frames - 1)));

  const palm = (o = {}) => makeHand({ spread: 0.55, ...o });
  const victory = (o = {}) => makeHand({ thumb: 0.8, index: 0, middle: 0, ring: 1, pinky: 1, spread: 1, ...o });
  const point = (o = {}) => makeHand({ thumb: 0.75, index: 0, middle: 1, ring: 1, pinky: 1, ...o });

  test('pointing steers, and the ring on the picture is where the finger is', async ({ page }) => {
    // The middle of the comfortable area: fingertip at x 0.5, y 0.4 of the camera frame.
    const base = point();
    const tip = base.normalized[8];
    const centred = point({ centerX: 0.5 + (0.5 - tip.x), centerY: 0.5 + (0.4 - tip.y) });
    const state = await show(page, hold(centred, 20));
    expect(state.active).toBe('Pointing_Up');
    expect(state.handInfl).toBeGreaterThan(0.8);
    await expect(page.locator('#gname')).toHaveText('POINT');
    await expect(page.locator('#nstatus')).toHaveText('Follows your finger');
    await expect(page.locator('#hand-guide .active')).toHaveAttribute('data-gesture', 'Pointing_Up');
    await expect(page.locator('#hand-cursor')).toHaveClass(/active/);

    const { width, height } = page.viewportSize()!;
    await expect.poll(async () => {
      const box = (await page.locator('#hand-cursor').boundingBox())!;
      return Math.hypot(box.x + box.width / 2 - width / 2, box.y + box.height / 2 - height / 2);
    }).toBeLessThan(3);
  });

  test('REGRESSION: showing a palm does not zoom, moving it does', async ({ page }) => {
    // Distance used to be tied to the size of the hand in the picture, so the view
    // lurched to wherever that hand happened to be the moment it was recognised.
    const before = (await show(page, [null])).targetCameraRadius;
    for (const scale of [0.6, 1.4]) {
      const shown = await show(page, hold(palm({ scale })));
      expect(shown.active).toBe('Open_Palm');
      expect(shown.targetCameraRadius).toBeCloseTo(before, 3);
      await show(page, hold(null));
    }

    const closer = await show(page, [...hold(palm()), ...glide(1, 1.35, (scale) => palm({ scale }))]);
    expect(closer.targetCameraRadius).toBeLessThan(before * 0.75);
    await expect(page.locator('#hand-cursor-label')).toHaveText(/^Zoom 1\.[3-9]x$/);

    await show(page, hold(null));
    const back = await show(page, [...hold(palm()), ...glide(1, 0.75, (scale) => palm({ scale }))]);
    expect(back.targetCameraRadius).toBeGreaterThan(closer.targetCameraRadius * 1.25);
  });

  test('REGRESSION: showing a V does not change the turbulence, sliding it does', async ({ page }) => {
    const before = (await show(page, [null])).chaos;
    for (const centerX of [0.25, 0.75]) {
      const shown = await show(page, hold(victory({ centerX })));
      expect(shown.active).toBe('Victory');
      expect(shown.chaos).toBeCloseTo(before, 3);
      await show(page, hold(null));
    }

    // To the person's right, which is the left of the camera's picture.
    const more = await show(page, [...hold(victory()), ...glide(0.5, 0.25, (centerX) => victory({ centerX })), ...hold(victory({ centerX: 0.25 }))]);
    expect(more.chaos).toBeGreaterThan(before + 0.6);
    await expect(page.locator('#hand-cursor-label')).toHaveText(/^Turbulence \d+%$/);

    const less = await show(page, [...glide(0.25, 0.5, (centerX) => victory({ centerX })), ...hold(victory())]);
    expect(less.chaos).toBeLessThan(more.chaos - 0.5);
  });

  test('losing the hand for a moment changes nothing', async ({ page }) => {
    await show(page, hold(point(), 20));
    // A fast movement blurs the hand out of a few frames.
    const lost = await show(page, hold(null, 9));
    expect(lost.active).toBe('Pointing_Up');
    await expect(page.locator('#gname')).toHaveText('POINT');
    await expect(page.locator('#hand-cursor')).toHaveClass(/active/);

    const gone = await show(page, hold(null, 20));
    expect(gone.active).toBe(null);
    await expect(page.locator('#nstatus')).toHaveText('Show your hand');
    await expect(page.locator('#hand-cursor')).not.toHaveClass(/active/);
    // A hand that is still not found is most likely too far away or in the dark.
    await show(page, hold(null, 150));
    await expect(page.locator('#nstatus')).toHaveText('Come closer or add light');
  });

  test('one stray frame is not a gesture', async ({ page }) => {
    const state = await show(page, [null, null, palm(), ...hold(null, 8)]);
    expect(state.active).toBe(null);
    await expect(page.locator('#gname')).toHaveText('NO HAND');
  });

  test('a hand hanging at rest is not a command, and is told what to do', async ({ page }) => {
    const resting = palm({ tilt: Math.PI, centerY: 0.4 });
    const state = await show(page, hold(resting));
    expect(state.active).toBe(null);
    await expect(page.locator('#nstatus')).toHaveText('Raise your hand');
    await expect(page.locator('#hand-cursor')).not.toHaveClass(/active/);
  });
});

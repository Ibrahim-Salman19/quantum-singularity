import { test, expect, devices } from '@playwright/test';

async function boot(page) {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    try { localStorage.setItem('qs_guide_dismissed_v4', '1'); } catch (e) {}
  });
  await page.goto('/?quality=minimal');
  await page.waitForFunction(() => (window as any).__qsReady === true, null, { timeout: 45000 });
  await page.waitForFunction(() => document.body.dataset.stage === 'live', null, { timeout: 20000 });
}

// Exactly one way to the controls: the panel itself, or the button that opens it.
async function expectControlsReachable(page, compact: boolean) {
  await expect(page.locator('#mobile-toggle-btn')).toBeVisible({ visible: compact });
  await expect(page.locator('#controls')).toBeVisible({ visible: !compact });
}

// Panels that are on screen together must not cover each other or leave the screen.
async function overlaps(page) {
  await page.keyboard.press('Shift'); // keeps the panels from stepping back mid-check
  await page.waitForTimeout(350); // drawer transition
  return page.evaluate(() => {
    const boxes = ['#info', '#mobile-toggle-btn', '#controls', '#nui', '#hand-guide', '#bottom-hud'].map((selector) => {
      const element = document.querySelector(selector);
      return { selector, element, rect: element.getBoundingClientRect(), shown: element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) };
    }).filter((box) => box.shown && box.rect.height > 0);
    const problems = boxes.length < 3 ? [`only ${boxes.map((box) => box.selector)} on screen`] : [];
    for (const { selector, rect } of boxes) {
      if (rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1) problems.push(`${selector} leaves the screen`);
    }
    for (let i = 0; i < boxes.length; i++) {
      for (let k = i + 1; k < boxes.length; k++) {
        if (boxes[i].element.contains(boxes[k].element)) continue;
        const a = boxes[i].rect, b = boxes[k].rect;
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
          problems.push(`${boxes[i].selector} covers ${boxes[k].selector}`);
        }
      }
    }
    return problems;
  });
}

const smallText = (page) => page.evaluate(() => {
  const found = new Set<string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = (walker.currentNode as Text).data.trim();
    const element = walker.currentNode.parentElement;
    if (!text || element.closest('script, style, noscript, .sr-only') || !element.checkVisibility()) continue;
    const size = parseFloat(getComputedStyle(element).fontSize);
    if (size < 10) found.add(`${size}px "${text.slice(0, 30)}"`);
  }
  return [...found];
});

test('desktop: the controls stay reachable and nothing overlaps across the breakpoints', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 800 });
  await boot(page);
  await expectControlsReachable(page, true);
  // REGRESSION: a window opened narrow and then widened kept the panel hidden after the
  // button that opens it was gone.
  for (const [width, height, compact] of [[1280, 800, false], [1024, 700, false], [800, 900, false], [1280, 460, true], [1600, 900, false], [700, 800, true]] as const) {
    await page.setViewportSize({ width, height });
    await expectControlsReachable(page, compact);
    expect(await overlaps(page), `${width}x${height}`).toEqual([]);
    expect(await smallText(page), `${width}x${height}`).toEqual([]);
  }
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.keyboard.press('p');
  await expect(page.locator('#hud-mode')).toContainText('draw calls', { timeout: 10000 });
  expect(await overlaps(page), 'with performance stats').toEqual([]);
  // The longer readout must not run into the next cell either.
  const [mode, next] = await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('hud-mode'));
    return [range.getBoundingClientRect().right, document.getElementById('hud-particles').getBoundingClientRect().left];
  });
  expect(mode).toBeLessThanOrEqual(next);
});

for (const [name, compact] of [['iPad Pro 11', false], ['iPhone 14', true], ['iPhone 14 landscape', true], ['iPhone SE', true]] as const) {
  test.describe(name, () => {
    const { defaultBrowserType, ...device } = devices[name];
    test.use(device);
    // REGRESSION: tablets have a coarse pointer but the full layout, and got neither the
    // panel nor the button.
    test('the controls are reachable, legible and clear of other panels', async ({ page }) => {
      await boot(page);
      await expectControlsReachable(page, compact);
      expect(await overlaps(page)).toEqual([]);
      expect(await smallText(page)).toEqual([]);
      if (!compact) return;
      await page.locator('#mobile-toggle-btn').tap();
      await expect(page.locator('#controls')).toBeVisible();
      expect(await overlaps(page), 'drawer open').toEqual([]);
      await expect(page.locator('#pause-btn')).toBeInViewport();
      await page.locator('#mobile-toggle-btn').tap();
      await expect(page.locator('#controls')).toBeHidden();
    });
  });
}

// REGRESSION: on a phone the controls opened on top of the shape they change.
for (const [name, viewport] of Object.entries({
  phone: { width: 360, height: 702 }, 'small phone': { width: 320, height: 568 },
  'phone on its side': { width: 740, height: 360 }, 'narrow window': { width: 700, height: 900 }
})) {
  test(`the middle of the field stays in view while the controls are open: ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await boot(page);
    const middle = () => page.evaluate(() => {
      const { camera, THREE } = (window as any).__qsGesture;
      const at = new THREE.Vector3().project(camera);
      return { x: (at.x + 1) / 2 * innerWidth, y: (1 - at.y) / 2 * innerHeight };
    });
    const closed = await middle();
    expect(Math.hypot(closed.x - viewport.width / 2, closed.y - viewport.height / 2)).toBeLessThan(1);

    await page.click('#mobile-toggle-btn');
    await page.waitForTimeout(1500);
    const { x, y } = await middle();
    const covering = await page.evaluate(([px, py]) => ['#controls', '#mobile-toggle-btn', '#bottom-hud'].filter((selector) => {
      const r = document.querySelector(selector).getBoundingClientRect();
      // Room for the heart of the shape, not just its centre point.
      return px > r.left - 40 && px < r.right + 40 && py > r.top - 40 && py < r.bottom + 40;
    }), [x, y]);
    expect(covering, `the middle is at ${Math.round(x)}, ${Math.round(y)}`).toEqual([]);
    expect(await overlaps(page)).toEqual([]);

    // The button must not move from under the thumb while going through the shapes.
    const toggle = () => page.evaluate(() => document.querySelector('#mobile-toggle-btn').getBoundingClientRect().top);
    const before = await toggle();
    for (const [shape, title] of [[4, /Hopf/], [0, /Singularity/]] as const) {
      await page.click(`.btn-preset[data-shape="${shape}"]`);
      await expect(page.locator('#info-title')).toHaveText(title, { timeout: 15000 });
      expect(await toggle(), `shape ${shape}`).toBe(before);
    }

    await page.click('#mobile-toggle-btn');
    await expect.poll(async () => { const m = await middle(); return Math.round(Math.hypot(m.x - closed.x, m.y - closed.y)); }).toBe(0);
  });
}

// With the camera on there is a preview, a strip of gestures and a ring besides the rest.
for (const [name, viewport] of Object.entries({
  phone: { width: 360, height: 702 }, 'phone on its side': { width: 740, height: 360 }, laptop: { width: 1280, height: 720 }
})) {
  test(`playing by hand, nothing covers anything else: ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await boot(page);
    await page.evaluate(() => {
      document.querySelector('#camera-toggle').setAttribute('aria-pressed', 'true');
      (window as any).__qsGesture.feed({ landmarks: [], worldLandmarks: [], gestures: [], timestamp: 1 }, 1000);
    });
    await expect(page.locator('#hand-guide')).toBeVisible();
    expect(await overlaps(page)).toEqual([]);
  });
}

// REGRESSION: on a phone the reason was hidden while playing by hand, so the button seemed dead.
test('a refused microphone says so and what to do, also while playing by hand on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 702 });
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('refused', 'NotAllowedError'));
  });
  await boot(page);
  await page.evaluate(() => {
    document.querySelector('#camera-toggle').setAttribute('aria-pressed', 'true');
    (window as any).__qsGesture.feed({ landmarks: [], worldLandmarks: [], gestures: [], timestamp: 1 }, 1000);
  });
  await page.click('#audio-toggle');
  await expect(page.locator('#astatus')).toContainText('site settings');
  await expect(page.locator('#astatus')).toBeInViewport({ ratio: 1 });
  expect(await overlaps(page)).toEqual([]);
});

test('the buttons that leave the guide are in view without scrolling, on nothing see-through', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 360, height: 702 }]) {
    await page.setViewportSize(viewport);
    await boot(page);
    await page.click('#hud-help-btn');
    await expect(page.locator('#modal-continue')).toBeInViewport({ ratio: 1 });
    // On a laptop the whole guide fits, down to its last row.
    if (viewport.width === 1280) {
      await expect(page.locator('#guide-card .card-desc').last()).toBeInViewport({ ratio: 1 });
      await expect(page.locator('#guide-card .shortcut-chip').last()).toBeInViewport({ ratio: 1 });
    }
    await expect(page.locator('#guide-card .modal-footer')).toHaveCSS('background-color', /^rgb\(/);
  }
});

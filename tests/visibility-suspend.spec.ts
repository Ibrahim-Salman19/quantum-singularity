import { test, expect } from '@playwright/test';

// Guards the tab-hide teardown contract (README/ARCHITECTURE: "full teardown on
// tab hide"): when the tab goes hidden the camera and microphone must be fully
// stopped, and on return they must be re-acquired ONLY if they were on at hide
// time. MediaStreamTracks cannot be restarted once stopped, so a hidden-tab
// suspend has to run the whole guarded enable path again on restore.
test.describe('Tab hide teardown & restore', () => {
  test('hiding the tab stops the camera; returning re-acquires it', async ({ page }) => {
    // The camera pipeline (model download + WASM init) is slow on software
    // rasterisers, and this test drives it twice (enable, suspend, re-enable).
    test.setTimeout(300000);
    page.on('pageerror', (e) => { throw new Error(`pageerror: ${e.message}`); });

    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });

    // Camera on, via the canonical control.
    await page.click('#camera-toggle');
    await expect
      .poll(async () => page.locator('#camera-toggle').textContent(), { timeout: 150000 })
      .toContain('Disable camera');
    await expect(page.locator('#backend-badge')).toContainText('on-device');

    // Simulate the tab going hidden (document.hidden is not directly settable).
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Full teardown: toggle back to "Enable camera", backend badge to "camera off".
    await expect(page.locator('#camera-toggle')).toHaveText('Enable camera', { timeout: 15000 });
    await expect(page.locator('#backend-badge')).toContainText('camera off');
    await expect(page.locator('#camera-toggle')).toHaveAttribute('aria-pressed', 'false');

    // Tab becomes visible again: camera is re-acquired automatically.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect
      .poll(async () => page.locator('#camera-toggle').textContent(), { timeout: 150000 })
      .toContain('Disable camera');
    await expect(page.locator('#backend-badge')).toContainText('on-device');
  });

  test('a camera that was off before hiding stays off on return', async ({ page }) => {
    test.setTimeout(120000);

    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });

    // The camera is never enabled in this test.
    await expect(page.locator('#camera-toggle')).toHaveText('Enable camera');

    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Never re-enabled: the visitor did not have it on.
    await expect(page.locator('#camera-toggle')).toHaveText('Enable camera', { timeout: 15000 });
    await expect(page.locator('#backend-badge')).toContainText('camera off');
  });

  // Loading the gesture engine takes seconds. A tab hidden in that time used to end up
  // with a live camera nobody could see, because only a finished start was torn down.
  test('REGRESSION: hiding the tab while the camera is starting leaves no live track', async ({ page }) => {
    test.setTimeout(120000);
    await recordStreams(page);
    // Hold the gesture engine back so the tab is certainly hidden mid-start.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/vision_bundle\.mjs|\.task$|vision_wasm/, async (route) => { await held; await route.continue().catch(() => {}); });
    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });

    await page.click('#camera-toggle');
    await setHidden(page, true);
    release();
    await expect(page.locator('#camera-toggle')).toHaveText('Enable camera', { timeout: 60000 });
    await page.waitForTimeout(1500);
    expect(await liveTracks(page)).toBe(0);
    await expect(page.locator('#nstatus')).not.toContainText(/unavailable|failed/i);
  });

  test('REGRESSION: hiding the tab while the microphone prompt is open leaves no live track', async ({ page }) => {
    test.setTimeout(120000);
    await recordStreams(page, 800);
    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });

    await page.click('#audio-toggle');
    await setHidden(page, true);
    await expect.poll(() => page.evaluate(() => (window as any).__streams.length), { timeout: 15000 }).toBe(1);
    await expect.poll(() => liveTracks(page), { timeout: 5000 }).toBe(0);

    // It was wanted, so it comes back with the tab.
    await setHidden(page, false);
    await expect(page.locator('#audio-toggle')).toHaveAttribute('aria-pressed', 'true', { timeout: 30000 });
    expect(await liveTracks(page)).toBe(1);
  });
});

async function setHidden(page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

// Keeps every stream the page is given, optionally answering late like a permission prompt.
async function recordStreams(page, delayMs = 0) {
  await page.addInitScript((delay) => {
    (window as any).__streams = [];
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      const stream = await original(constraints);
      (window as any).__streams.push(stream);
      return stream;
    };
  }, delayMs);
}

const liveTracks = (page) => page.evaluate(() => (window as any).__streams
  .flatMap((stream: MediaStream) => stream.getTracks())
  .filter((track: MediaStreamTrack) => track.readyState === 'live').length);

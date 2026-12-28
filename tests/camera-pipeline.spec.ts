import { test, expect } from '@playwright/test';

// Full end-to-end camera pipeline: click "Enable camera", grant permission via
// the fake device flags, wait for the MediaPipe model to download from the CDN
// and the gesture backend to initialize. Guards the model bundle regression:
// Google serves gesture_recognizer.task as a nested ZIP bundle, and the model
// cache validation must accept it.
test.describe('Camera & Gesture Backend Pipeline', () => {
  test('camera enables and gesture backend reaches "Hand tracking active"', async ({ page }) => {
    test.setTimeout(120000);
    page.on('pageerror', (e) => { throw new Error(`pageerror: ${e.message}`); });

    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });

    // Use the canonical control. This used to branch on whether the first-visit
    // guide had opened yet, which raced its 600 ms timer: when it lost, nothing
    // enabled the camera and the test waited out its full poll timeout.
    await page.click('#camera-toggle');

    const status = page.locator('#nstatus');
    await expect(status).not.toHaveText('', { timeout: 10000 });

    await expect
      .poll(async () => page.locator('#camera-toggle').textContent(), {
        timeout: 90000,
        message: 'camera toggle should reach "Disable camera"'
      })
      .toContain('Disable camera');

    await expect(page.locator('#backend-badge')).toContainText('on device');
    // After the first no-hand inference completes, the live status settles on
    // "Show your hand". Under system load a cold start can sit in "Hand
    // tracking active" briefly, so poll generously.
    await expect
      .poll(async () => page.locator('#nstatus').textContent(), {
        timeout: 60000,
        message: 'status should settle on "Show your hand"'
      })
      .toContain('Show your hand');
  });

  test('camera toggle round-trips back to off and resets the status', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });

    await page.click('#camera-toggle');

    await expect
      .poll(async () => page.locator('#camera-toggle').textContent(), { timeout: 150000 })
      .toContain('Disable camera');

    await page.click('#camera-toggle');
    await expect(page.locator('#camera-toggle')).toHaveText('Enable camera', { timeout: 10000 });
    await expect(page.locator('#backend-badge')).toContainText('camera off');
    await expect(page.locator('#gname')).toHaveText('No gesture');
    await expect(page.locator('#camera-toggle')).toHaveAttribute('aria-pressed', 'false');
  });

  // The unpkg mirror used to be tried only for the MediaPipe module. The WASM runtime is
  // downloaded later, and when jsdelivr failed there the camera simply did not start.
  test('REGRESSION: the camera starts from the second mirror when the first is down', async ({ page }) => {
    test.setTimeout(150000);
    await page.route(/cdn\.jsdelivr\.net\/npm\/@mediapipe\//, (route) => route.abort());
    const mirrored = new Set<string>();
    page.on('requestfinished', (request) => {
      if (/unpkg\.com.*\.wasm$/.test(request.url())) mirrored.add(new URL(request.url()).pathname);
    });
    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => window.__qsReady === true, { timeout: 45000 });
    await page.click('#camera-toggle');
    await expect(page.locator('#camera-toggle')).toHaveText('Disable camera', { timeout: 90000 });
    expect(mirrored.size).toBe(1);
  });

  // Reading a frame takes tens of milliseconds. On the page that is a dropped frame of
  // the field each time, so it belongs in a worker wherever one can run.
  test('hands are read in a worker, or on the page where a worker cannot do it', async ({ page, browser }) => {
    test.setTimeout(240000);
    const start = async (p) => {
      await p.goto('/', { waitUntil: 'load', timeout: 60000 });
      await p.waitForFunction(() => (window as any).__qsReady === true, null, { timeout: 45000 });
      await p.click('#camera-toggle');
      await expect(p.locator('#camera-toggle')).toHaveText('Disable camera', { timeout: 90000 });
      await expect(p.locator('#nstatus')).toHaveText('Show your hand', { timeout: 60000 });
      return p.evaluate(() => (window as any).__qsGesture.engine().place);
    };
    expect(await start(page)).toBe('worker');
    await page.close();

    const old = await browser.newPage();
    await old.addInitScript(() => { delete (window as any).Worker; });
    expect(await start(old)).toBe('page');
    await old.close();
  });
});

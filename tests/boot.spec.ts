import { test, expect } from '@playwright/test';

/**
 * What the visitor gets when loading goes wrong. Three.js used to come from a CDN; when
 * that request stalled, the page sat there looking ready with every control dead and
 * no message.
 */
const banner = (page) => page.locator('#fatal-banner');

test.beforeEach(async ({ page }) => {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    try { localStorage.setItem('qs_guide_dismissed_v4', '1'); } catch (e) {}
  });
});

test('the field runs with every other host unreachable, and only fonts are ever asked for', async ({ page }) => {
  const outside = new Set<string>();
  await page.route((url) => url.hostname !== '127.0.0.1', (route) => {
    outside.add(new URL(route.request().url()).hostname);
    return route.abort();
  });
  await page.goto('/?quality=minimal');
  await page.waitForFunction(() => (window as any).__qsReady === true, null, { timeout: 45000 });
  await page.waitForTimeout(2000);
  // Nothing about the visitor reaches the MediaPipe hosts until they enable the camera.
  expect([...outside].filter((host) => !/^fonts\.(googleapis|gstatic)\.com$/.test(host))).toEqual([]);
  await expect(banner(page)).not.toHaveClass(/visible/);
});

test('a stalled download is reported, and the notice goes away if it finishes after all', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/three.module.min.js', async (route) => { await held; await route.continue().catch(() => {}); });
  await page.clock.install();
  await page.goto('/?quality=minimal', { waitUntil: 'commit' });
  await expect(page.locator('#hud-mode')).toHaveText('Loading');
  await page.waitForTimeout(500);
  await expect(banner(page)).not.toHaveClass(/visible/);
  await page.clock.fastForward(12500);
  await expect(banner(page)).toHaveClass(/visible/);
  await expect(banner(page)).toContainText('Still loading');

  release();
  await page.waitForFunction(() => (window as any).__qsReady === true, null, { timeout: 45000 });
  await expect(banner(page)).not.toHaveClass(/visible/);
});

for (const [what, file, message] of [
  ['the app itself', '**/src/main.js', 'could not be downloaded'],
  ['the 3D engine', '**/three.module.min.js', '3D engine could not be loaded']
]) {
  test(`a failed download of ${what} is reported at once`, async ({ page }) => {
    await page.route(file, (route) => route.abort());
    await page.goto('/', { waitUntil: 'commit' });
    await expect(banner(page)).toContainText(message, { timeout: 10000 });
    await expect(banner(page)).toHaveClass(/visible/);
  });
}

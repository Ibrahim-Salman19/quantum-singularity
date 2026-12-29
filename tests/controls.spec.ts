import { test, expect } from '@playwright/test';
import fs from 'node:fs';

/**
 * Behaviour of the controls a visitor uses without a camera: zoom, shortcuts, pause,
 * the action buttons and the saved picture. Each REGRESSION test reproduces a bug that
 * shipped in 6.0.0.
 */
async function boot(page, path = '/?quality=minimal') {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    try { localStorage.setItem('qs_guide_dismissed_v4', '1'); } catch (e) {}
  });
  await page.goto(path);
  await page.waitForFunction(() => (window as any).__qsReady === true, null, { timeout: 45000 });
}
const radius = (page) => page.evaluate(() => (window as any).__qsGesture.animationState().cameraRadius);
const simTime = (page) => page.evaluate(() => (window as any).__qsGesture.animationState().simTime);
const nextFrames = (page) => page.evaluate(() => new Promise((resolve) => {
  let left = 5;
  const step = () => (left-- ? requestAnimationFrame(step) : resolve(null));
  step();
}));

test.describe('Zoom', () => {
  test('REGRESSION: a scrolled distance stays, and double-click and Reset restore the default', async ({ page }) => {
    await boot(page);
    await expect.poll(() => radius(page), { timeout: 15000 }).toBeCloseTo(140, -1);

    await page.mouse.move(640, 300);
    for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 400);
    await expect.poll(() => radius(page), { timeout: 15000 }).toBeGreaterThan(180);
    // Damping finishes, then nothing may pull the camera back.
    await page.waitForTimeout(1500);
    const chosen = await radius(page);
    expect(chosen).toBeGreaterThan(180);
    await page.waitForTimeout(1500);
    expect(Math.abs(await radius(page) - chosen)).toBeLessThan(2);

    await page.mouse.dblclick(640, 300);
    await expect.poll(() => radius(page), { timeout: 20000 }).toBeLessThan(142);

    for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 400);
    await expect.poll(() => radius(page), { timeout: 15000 }).toBeGreaterThan(180);
    await page.waitForTimeout(1500);
    await page.keyboard.press('r');
    await expect.poll(() => radius(page), { timeout: 20000 }).toBeLessThan(142);
  });
});

test.describe('Shortcuts', () => {
  test('REGRESSION: they keep working after a slider has been used', async ({ page }) => {
    await boot(page);
    await page.locator('#chaos').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#chaos')).toBeFocused();

    await page.keyboard.press('2');
    await expect(page.locator('.btn-preset[data-shape="1"]')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press(' ');
    await expect(page.locator('#hud-fps')).toHaveText('FPS: PAUSED');
    await page.keyboard.press(' ');
    await page.keyboard.press('h');
    await expect(page.locator('#guide-overlay')).toHaveClass(/visible/);
  });

  test('every action has a button, for visitors without a keyboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await boot(page);
    await page.locator('#pause-btn').click();
    await expect(page.locator('#hud-fps')).toHaveText('FPS: PAUSED');
    await expect(page.locator('#pause-btn')).toHaveText('Resume');
    await page.locator('#pause-btn').click();
    await expect(page.locator('#pause-btn')).toHaveText('Pause');

    await page.locator('#share-btn').click();
    await expect(page.locator('#toast')).toHaveText('Link copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('#t=');

    await page.locator('#chaos').fill('1.5');
    await page.locator('#reset-btn').click();
    expect(Number(await page.inputValue('#chaos'))).toBeCloseTo(0.18, 2);
  });
});

test.describe('Pause', () => {
  // Fraction of the picture that is not background, read from what is on screen.
  async function litShare(page) {
    const png = (await page.screenshot()).toString('base64');
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data: px } = context.getImageData(image.width / 4, image.height / 4, image.width / 2, image.height / 2);
      let lit = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 90) lit++;
      return lit / (px.length / 4);
    }, png);
  }

  test('REGRESSION: resizing a paused field does not blank it', async ({ page }) => {
    await boot(page);
    await page.keyboard.press('f');
    await page.waitForTimeout(1000);
    await page.keyboard.press(' ');
    await page.waitForTimeout(1300);
    expect(await litShare(page)).toBeGreaterThan(0.02);
    await page.setViewportSize({ width: 1000, height: 640 });
    await page.waitForTimeout(600);
    expect(await litShare(page)).toBeGreaterThan(0.02);
  });

  test('time stands still, but the frozen field can still be turned and zoomed', async ({ page }) => {
    await boot(page);
    await page.keyboard.press(' ');
    await nextFrames(page);
    const frozenAt = await simTime(page);
    const before = await radius(page);
    await page.mouse.move(640, 300);
    for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 400);
    await expect.poll(() => radius(page), { timeout: 10000 }).toBeGreaterThan(before + 10);
    expect(await simTime(page)).toBe(frozenAt);
    await page.keyboard.press(' ');
    await expect.poll(() => simTime(page), { timeout: 10000 }).toBeGreaterThan(frozenAt);
  });
});

test.describe('Saved picture', () => {
  test('S downloads a PNG of the view at twice its size', async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 480 });
    await boot(page);
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('s')]);
    expect(download.suggestedFilename()).toMatch(/^quantum-singularity-\d+\.png$/);
    const png = fs.readFileSync(await download.path());
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 960]);
    await expect(page.locator('#toast')).toHaveText('Image saved');
  });

  test('REGRESSION: saving many pictures does not cost the page its WebGL context', async ({ page }) => {
    // Each one used to open a WebGL context, and browsers drop the oldest of 16.
    await page.setViewportSize({ width: 480, height: 360 });
    await boot(page);
    await page.evaluate(() => {
      (window as any).__lost = 0;
      document.querySelector('canvas.webgl-canvas').addEventListener('webglcontextlost', () => { (window as any).__lost++; });
      HTMLAnchorElement.prototype.click = function () {};
    });
    for (let i = 0; i < 18; i++) await page.keyboard.press('s');
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as any).__lost)).toBe(0);
    await expect(page.locator('#fatal-banner')).not.toHaveClass(/visible/);
  });
});

test.describe('Reduced motion', () => {
  test('starts at the slowest speed and drops the beat flash', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await boot(page);
    expect(Number(await page.inputValue('#speed'))).toBeCloseTo(0.2, 2);

    // The fake microphone beeps once a second, which the onset detector hears as a beat.
    await page.locator('#audio-toggle').click();
    await expect(page.locator('#audio-toggle')).toHaveAttribute('aria-pressed', 'true', { timeout: 30000 });
    const seen = await page.evaluate(() => new Promise<{ pulse: number, flash: number }>((resolve) => {
      const max = { pulse: 0, flash: 0 };
      const started = performance.now();
      const step = () => {
        const { pulse, flash } = (window as any).__qsAudio.state();
        max.pulse = Math.max(max.pulse, pulse);
        max.flash = Math.max(max.flash, flash);
        if (performance.now() - started > 15000 || (max.pulse > 0.2 && performance.now() - started > 4000)) resolve(max);
        else requestAnimationFrame(step);
      };
      step();
    }));
    expect(seen.pulse).toBeGreaterThan(0.2);
    expect(seen.flash).toBe(0);
  });
});

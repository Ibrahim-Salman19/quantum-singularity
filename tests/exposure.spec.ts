import { test, expect } from '@playwright/test';

// Particles blend additively, so a dense region sums far past display white. Before the
// HDR pipeline that burned every shape out to flat white scribbles on exactly the
// hardware that should show it best, and the only check looked at one shape 1.5 seconds
// in. These render the largest tier at a fixed simulated moment and measure the picture.
//
// The clock is Playwright's fake one, paused once the app is ready: an installed
// clock otherwise keeps running in real time and the rasteriser's speed would
// decide how many frames are drawn. Paused, the frame is taken at the same
// simulated moment on every machine.
test.use({ viewport: { width: 640, height: 400 } });

const NAMES = ['Singularity', 'Lotus', 'Tesseract', 'Attractor', 'Hopf', 'Lorenz'];

async function boot(page, path: string) {
  test.setTimeout(240000);
  await page.addInitScript(() => {
    localStorage.setItem('qs_guide_dismissed_v4', '1');
    // Keep the last frame readable after compositing.
    const getContext = HTMLCanvasElement.prototype.getContext;
    (HTMLCanvasElement.prototype as any).getContext = function (this: HTMLCanvasElement, type: string, attrs?: object) {
      if (type === 'webgl2' || type === 'webgl') attrs = { ...(attrs || {}), preserveDrawingBuffer: true };
      return (getContext as any).call(this, type, attrs);
    };
  });
  await page.clock.install();
  await page.goto(path, { waitUntil: 'load' });
  await expect
    .poll(() => page.evaluate(() => (window as any).__qsReady === true), { timeout: 60000 })
    .toBe(true);
  // The clock runs on until the pause arrives, so the target has to be further ahead than
  // a loaded machine takes to answer. 100 ms was not: "Cannot fast-forward to the past".
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5000));
}

// Coarse steps: the opening and the morphs run on real time, so few frames are needed.
async function run(page, seconds: number, stepMs = 200) {
  for (let t = 0; t < seconds * 1000; t += stepMs) {
    await page.clock.fastForward(stepMs);
    await page.evaluate(() =>
      (document.querySelector('canvas.webgl-canvas') as HTMLCanvasElement).getContext('webgl2')!.finish()
    );
  }
}

/** Share of white, dark and coloured pixels, plus the mean luminance of any discs asked for. */
function measure(page, discs: { x: number; y: number; r: number }[] = []) {
  return page.evaluate((discs) => {
    const src = document.querySelector('canvas.webgl-canvas') as HTMLCanvasElement;
    const copy = document.createElement('canvas');
    copy.width = src.width;
    copy.height = src.height;
    const ctx = copy.getContext('2d')!;
    ctx.drawImage(src, 0, 0);
    const px = ctx.getImageData(0, 0, copy.width, copy.height).data;
    const n = px.length / 4;
    let white = 0, dark = 0, lit = 0, saturation = 0;
    const sums = discs.map(() => [0, 0]);
    for (let i = 0; i < n; i++) {
      const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      if (min >= 235) white++;
      if (y < 40) dark++;
      if (y > 60) { lit++; saturation += (max - min) / max; }
      const cx = (i % copy.width) / copy.height, cy = Math.floor(i / copy.width) / copy.height;
      discs.forEach((d, k) => {
        if (Math.hypot(cx - d.x * copy.width / copy.height, cy - d.y) < d.r) { sums[k][0] += y / 255; sums[k][1]++; }
      });
    }
    return { white: white / n, dark: dark / n, lit: lit / n, saturation: saturation / Math.max(1, lit), discs: sums.map(([s, c]) => s / c) };
  }, discs);
}

for (const [index, name] of NAMES.entries()) {
  test(`${name}: coloured light on a dark sky, not a white-out`, async ({ page }) => {
    await boot(page, `/?quality=high#t=${index}`);
    await run(page, 4);
    await expect(page.locator('#info-title')).toContainText(name);
    const frame = await measure(page);
    console.log(`exposure ${name}: ${JSON.stringify(frame)}`);
    expect(frame.white, 'share of near-white pixels').toBeLessThan(0.02);
    expect(frame.dark, 'share of dark pixels').toBeGreaterThan(0.4);
    expect(frame.lit, 'share of clearly lit pixels').toBeGreaterThan(0.02);
    expect(frame.saturation, 'mean saturation of the lit pixels').toBeGreaterThan(0.3);
  });
}

test('the singularity casts a shadow, and the disk is brighter on the side that approaches', async ({ page }) => {
  await boot(page, '/?quality=high');
  await run(page, 4);
  // The hole is at the centre of the view. Its lower half has the near side of the disk
  // in front of it, so the shadow is measured in the upper half.
  const { discs: [shadow, above, left, right] } = await measure(page, [
    { x: 0.5, y: 0.445, r: 0.035 },
    { x: 0.5, y: 0.345, r: 0.03 },
    { x: 0.5 - 0.13, y: 0.5, r: 0.05 },
    { x: 0.5 + 0.13, y: 0.5, r: 0.05 }
  ]);
  console.log(`shadow ${shadow.toFixed(3)}, lensed arc ${above.toFixed(3)}, receding ${left.toFixed(3)}, approaching ${right.toFixed(3)}`);
  expect(shadow, 'inside the shadow').toBeLessThan(0.08);
  // The far side of a flat disk is only visible above the hole because its light is bent.
  expect(above, 'lensed far side of the disk').toBeGreaterThan(shadow * 3);
  expect(right, 'Doppler beaming').toBeGreaterThan(left * 1.15);
});

test('REGRESSION: the pointer visibly bends the field around it', async ({ page }) => {
  // Its pull used to move particles by at most 0.6 units in a field about 100 units wide.
  const spot = { x: 0.68, y: 0.52, r: 0.10 }, far = { x: 0.25, y: 0.52, r: 0.10 };
  const difference = async (moved: boolean) => {
    await run(page, 0.2);
    const shot = () => page.evaluate(() => {
      const src = document.querySelector('canvas.webgl-canvas') as HTMLCanvasElement;
      const copy = document.createElement('canvas');
      [copy.width, copy.height] = [src.width, src.height];
      const ctx = copy.getContext('2d')!;
      ctx.drawImage(src, 0, 0);
      return Array.from(ctx.getImageData(0, 0, copy.width, copy.height).data);
    });
    const before = await shot();
    for (let i = 0; i < 6; i++) {
      if (moved) await page.mouse.move(640 * spot.x + (i % 2), 400 * spot.y);
      await run(page, 0.1, 50);
    }
    const after = await shot();
    return [spot, far].map(({ x, y, r }) => {
      let sum = 0, count = 0;
      for (let i = 0; i < after.length; i += 4) {
        const p = i / 4, cx = p % 640, cy = Math.floor(p / 640);
        if (Math.hypot(cx - x * 640, cy - y * 400) > r * 400) continue;
        sum += Math.abs(after[i + 1] - before[i + 1]);
        count++;
      }
      return sum / count;
    });
  };
  await boot(page, '/?quality=high');
  await page.keyboard.press('f');
  await run(page, 4);
  const [still] = await difference(false);
  const [near, away] = await difference(true);
  console.log(`change at the pointer: ${still.toFixed(1)} untouched, ${near.toFixed(1)} touched; elsewhere ${away.toFixed(1)}`);
  expect(near).toBeGreaterThan(still * 1.6);
  expect(near).toBeGreaterThan(away * 1.6);
});

test('a tall screen steps back until the shape fits, and refits when turned', async ({ page }) => {
  const radius = () => page.evaluate(() => (window as any).__qsGesture.animationState().cameraRadius);
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(page, '/?quality=minimal');
  await run(page, 0.4);
  expect(await radius()).toBeGreaterThan(220);
  await page.setViewportSize({ width: 844, height: 390 });
  await run(page, 6);
  expect(await radius()).toBeLessThan(145);
  // A distance the visitor chose is theirs to keep.
  await page.mouse.move(420, 200);
  for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 300); await run(page, 0.2); }
  const chosen = await radius();
  expect(chosen).toBeGreaterThan(150);
  await page.setViewportSize({ width: 390, height: 844 });
  await run(page, 2);
  expect(Math.abs((await radius()) - chosen)).toBeLessThan(5);
});

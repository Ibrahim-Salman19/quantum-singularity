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

// GLSL leaves pow() of a negative number undefined and lets sin() and cos() be off by
// about 2^-11, so they can pass 1. The software renderers used here return the friendly
// answer; phones and laptops need not, and one NaN in an HDR frame is spread over the
// screen by the bloom blur. This draws every shape with the unfriendly answers and
// expects the same picture.
const UNFRIENDLY_MATHS = `
float qsNaN() { return uintBitsToFloat(0x7fc00000u); }
float qsPow(float x, float y) { return x < 0.0 ? qsNaN() : pow(x, y); }
vec2 qsPow(vec2 x, vec2 y) { return vec2(qsPow(x.x, y.x), qsPow(x.y, y.y)); }
vec3 qsPow(vec3 x, vec3 y) { return vec3(qsPow(x.xy, y.xy), qsPow(x.z, y.z)); }
vec4 qsPow(vec4 x, vec4 y) { return vec4(qsPow(x.xyz, y.xyz), qsPow(x.w, y.w)); }
float qsSin(float x) { return sin(x) * 1.0005; }
vec3 qsSin(vec3 x) { return sin(x) * 1.0005; }
float qsCos(float x) { return cos(x) * 1.0005; }
vec3 qsCos(vec3 x) { return cos(x) * 1.0005; }
#define pow qsPow
#define sin qsSin
#define cos qsCos
`;

// Mean luminance over a 32 x 20 grid, for each shape in turn.
async function gridPerShape(page) {
  const grids: number[][] = [];
  await run(page, 4);
  for (let i = 0; i < NAMES.length; i++) {
    if (i > 0) { await page.keyboard.press(String(i + 1)); await run(page, 2.4); }
    grids.push(await page.evaluate(() => {
      const src = document.querySelector('canvas.webgl-canvas') as HTMLCanvasElement;
      const copy = document.createElement('canvas');
      copy.width = 32; copy.height = 20;
      const ctx = copy.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, 0, 0, 32, 20);
      const px = ctx.getImageData(0, 0, 32, 20).data;
      return Array.from({ length: 640 }, (_, k) => (0.2126 * px[k * 4] + 0.7152 * px[k * 4 + 1] + 0.0722 * px[k * 4 + 2]) / 255);
    }));
  }
  return grids;
}

// Draws every shape with `find` replaced in each shader that has it.
async function drawPatched(browser, baseURL, find: string, replacement: string) {
  // One context each: a paused clock belongs to the context, not the page.
  const context = await browser.newContext({ baseURL, viewport: { width: 640, height: 400 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(({ find, replacement }) => {
    (window as any).__patched = 0;
    const shaderSource = WebGL2RenderingContext.prototype.shaderSource;
    WebGL2RenderingContext.prototype.shaderSource = function (shader, source) {
      if (source.includes(find)) (window as any).__patched++;
      return shaderSource.call(this, shader, source.replace(find, () => replacement));
    };
  }, { find, replacement });
  await boot(page, '/?quality=low');
  const grids = await gridPerShape(page);
  const patched: number = await page.evaluate(() => (window as any).__patched);
  await context.close();
  expect(errors).toEqual([]);
  return { grids, patched };
}

function expectSamePicture(label: string, a: number[][], b: number[][]) {
  NAMES.forEach((name, i) => {
    const off = a[i].map((y, k) => Math.abs(y - b[i][k]));
    const worst = Math.max(...off), mean = off.reduce((sum, d) => sum + d, 0) / off.length;
    console.log(`${label} ${name}: mean difference ${mean.toFixed(4)}, worst cell ${worst.toFixed(3)}`);
    expect.soft(mean, `${name}: mean difference`).toBeLessThan(0.01);
    expect.soft(worst, `${name}: worst cell`).toBeLessThan(0.12);
  });
}

test('REGRESSION: the picture does not depend on maths that GLSL leaves undefined', async ({ browser, baseURL }) => {
  const anchor = 'precision highp int;';
  const friendly = await drawPatched(browser, baseURL, anchor, anchor);
  const unfriendly = await drawPatched(browser, baseURL, anchor, anchor + UNFRIENDLY_MATHS);
  expect(unfriendly.patched, 'shaders drawn with the unfriendly maths').toBeGreaterThan(6);
  expectSamePicture('maths', friendly.grids, unfriendly.grids);
});

test('thinning out faint particles does not change the picture', async ({ browser, baseURL }) => {
  // A fifth of the black hole's particles are skipped to save fill. The rest have to carry
  // their light, or the outer disk goes dark on every device at once.
  const floor = 'const float FAINT = 0.016;';
  const thinned = await drawPatched(browser, baseURL, floor, floor);
  const everyone = await drawPatched(browser, baseURL, floor, 'const float FAINT = 0.0;');
  expect(everyone.patched, 'shaders drawn without the floor').toBeGreaterThan(0);
  expectSamePicture('thinning', thinned.grids, everyone.grids);
  // The faint outskirts of the disk are where light would go missing.
  const dim = everyone.grids[0].map((y, k) => ({ y, k })).filter(({ y }) => y > 0.05 && y < 0.25);
  const kept = dim.reduce((sum, { k }) => sum + thinned.grids[0][k], 0) / dim.reduce((sum, { y }) => sum + y, 0);
  console.log(`thinning: ${dim.length} dim cells keep ${(kept * 100).toFixed(1)}% of their brightness`);
  expect(dim.length).toBeGreaterThan(50);
  expect(kept).toBeGreaterThan(0.99);
  expect(kept).toBeLessThan(1.01);
});

test('REGRESSION: a device that cannot render to float buffers still gets the glow, without GL errors', async ({ page }) => {
  await page.addInitScript(() => {
    const getExtension = WebGL2RenderingContext.prototype.getExtension;
    WebGL2RenderingContext.prototype.getExtension = function (this: WebGL2RenderingContext, name: string) {
      return /color_buffer/.test(name) ? null : (getExtension as any).call(this, name);
    } as any;
  });
  const complaints: string[] = [];
  page.on('console', (message) => {
    if (/INVALID_|incomplete/i.test(message.text())) complaints.push(message.text());
  });
  await boot(page, '/?quality=low&bloom=0');
  await run(page, 4);
  const plain = await measure(page);
  await page.evaluate(() => {
    const slider = document.getElementById('bloom') as HTMLInputElement;
    slider.value = slider.max;
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await run(page, 1.2);
  const glowing = await measure(page);
  console.log(`8-bit lit share: ${plain.lit.toFixed(3)} without glow, ${glowing.lit.toFixed(3)} with it`);
  expect(complaints).toEqual([]);
  expect(glowing.lit, 'glow spreads light').toBeGreaterThan(plain.lit * 1.05);
  expect(glowing.white, 'and does not burn out').toBeLessThan(0.05);
});

test('REGRESSION: the glow is as wide on a dense screen as on a plain one', async ({ browser, baseURL }) => {
  // The blurs work in texels. Sized in device pixels, a 2x screen got half the glow width
  // for four times the work, and "Save image" (always 2x) did not match the screen.
  const draw = async (deviceScaleFactor: number) => {
    const context = await browser.newContext({ baseURL, deviceScaleFactor, viewport: { width: 640, height: 400 } });
    const page = await context.newPage();
    await boot(page, '/?quality=high&bloom=2.5');
    await run(page, 4);
    const width = await page.evaluate(() => (document.querySelector('canvas.webgl-canvas') as HTMLCanvasElement).width);
    // Just inside the shadow only the glow of the ring lights the picture.
    const { discs } = await measure(page, [{ x: 0.5, y: 0.455, r: 0.05 }]);
    await context.close();
    return { width, glow: discs[0] };
  };
  const plain = await draw(1), dense = await draw(2);
  console.log(`glow in the shadow: ${plain.glow.toFixed(4)} at 1x (${plain.width} px), ${dense.glow.toFixed(4)} at 2x (${dense.width} px)`);
  // Not exactly twice: the governor may already have lowered the resolution.
  expect(dense.width, 'really drawn at a higher resolution').toBeGreaterThan(plain.width * 1.4);
  expect(dense.glow / plain.glow).toBeGreaterThan(0.85);
  expect(dense.glow / plain.glow).toBeLessThan(1.15);
});

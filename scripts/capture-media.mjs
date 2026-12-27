#!/usr/bin/env node
/**
 * Regenerates the project media in docs/media/ from the running app.
 *
 *   npm start                                   # serve the repo on :8080
 *   node scripts/capture-media.mjs [baseUrl]    # requires ffmpeg on PATH
 *
 * Environment: QS_QUALITY picks the tier (default high); QS_ONLY=hero, interface
 * or card renders one part; QS_KEEP_MASTER=<path> keeps the lossless FFV1 master of
 * the loop.
 *
 * Outputs
 *   hero.mp4         16:9 loop, H.264, no audio (portfolio, LinkedIn)
 *   hero.webm        the same loop in VP9
 *   hero-poster.webp a still from the loop, for <video poster>
 *   hero.gif         a 480 px, 10 fps version so the README animates on GitHub
 *   interface.png    the full interface with its controls
 *   ../../og-image.jpg  the 1200x630 card shown when the site is shared
 *
 * Determinism: once the app is ready, Playwright's fake clock is paused and only
 * advanced by step(), so consecutive frames are exactly 1/FPS of simulated time
 * apart however slowly the machine renders.
 * That keeps the clip smooth even under a software rasteriser.
 *
 * Frames are read straight from the WebGL canvas. page.screenshot() stalls for
 * minutes while the clock is paused, so the interface still uses a DevTools
 * capture instead. An init script requests
 * preserveDrawingBuffer so the last rendered frame stays readable, and
 * toDataURL() returns it after gl.finish() has waited for the GPU.
 *
 * The loop: CAPTURE_S = LOOP_S + FADE_S seconds are rendered, and the last FADE_S
 * seconds are crossfaded into the first FADE_S. The field turns once in about two
 * minutes, so no clip this short ends on the view it opened with. The morph back to the
 * opening topology is therefore still settling as the crossfade starts: the eye follows
 * the particles into the disk while the opening frames fade in underneath.
 */
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'docs', 'media');
const BASE = (process.argv[2] || 'http://127.0.0.1:8080').replace(/\/$/, '');
const QUALITY = process.env.QS_QUALITY || 'high';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 24;
const STEP_MS = 1000 / FPS;
const WARMUP_S = 5; // past the opening collapse
const LOOP_S = 10;
const FADE_S = 0.5;
const CAPTURE_S = LOOP_S + FADE_S;
const UI_WARMUP_S = 6;
const ONLY = process.env.QS_ONLY || '';
const POSTER_S = 0; // the opening frame, so the poster hands over to playback without a jump

// Shape and palette chosen at each time in seconds. The clip opens on the defaults and
// returns to them before the crossfade begins.
const SCRIPT = [
    { at: 1.9, key: '2', palette: 2 }, // lotus, Ion Violet
    { at: 4.5, key: '4', palette: 4 }, // Clifford attractor, Spectrum
    { at: 7.0, key: '6', palette: 1 }, // Lorenz, Solar Supernova
    { at: LOOP_S - 0.9, key: '1', palette: 0 } // back to the accretion disk, across the join
];

const sh = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
const ffmpeg = (args) => sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const size = (f) => `${(fs.statSync(f).size / 1048576).toFixed(2)} MB`;

async function boot(page, url) {
    await page.clock.install();
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    // Poll from Node: in-page waits rely on timers, and the page's timers are now fake.
    for (let i = 0; i < 480; i++) {
        if (await page.evaluate(() => window.__qsReady === true)) {
            // An installed clock keeps running in real time; pause it so that only
            // step() advances it, one frame at a time.
            await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5000));
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('app never became ready');
}

// One frame: advance simulated time, then block until the GPU has finished it.
async function step(page) {
    await page.clock.fastForward(STEP_MS);
    await page.evaluate(() => document.querySelector('canvas.webgl-canvas')?.getContext('webgl2')?.finish());
}

async function grab(page, file) {
    const url = await page.evaluate(() => document.querySelector('canvas.webgl-canvas').toDataURL('image/png'));
    fs.writeFileSync(file, Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
}

const cardHtml = (field) => `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&family=Outfit:wght@300;400;500;600&display=block">
<style>
    * { margin: 0; box-sizing: border-box; }
    body { width: 1200px; height: 630px; overflow: hidden; color: #edf1ee; font-family: Outfit, sans-serif;
        background: linear-gradient(90deg, rgba(3,6,8,.90) 0%, rgba(3,6,8,.72) 34%, rgba(3,6,8,0) 62%),
            linear-gradient(0deg, rgba(3,6,8,.85) 0%, rgba(3,6,8,0) 30%), url(${field}) 0 0 / 1740px 630px no-repeat #030608; }
    main { position: absolute; inset: 88px 82px 50px; }
    .mono { font-family: "JetBrains Mono", monospace; }
    .eyebrow { color: #8fcbb8; font-size: 15px; letter-spacing: .2em; }
    h1 { margin-top: 30px; font-size: 96px; font-weight: 600; line-height: .95; letter-spacing: -.02em; }
    p { margin-top: 30px; font-size: 26px; font-weight: 300; line-height: 1.42; }
    ul { position: absolute; left: 0; bottom: 62px; display: flex; gap: 12px; padding: 0; list-style: none; font-size: 15px; }
    li { padding: 9px 16px; border: 1px solid rgba(222,235,229,.24); border-radius: 99px; background: rgba(3,6,8,.55); }
    b { color: #8fcbb8; font-weight: 500; }
    footer { position: absolute; inset: auto 0 0; display: flex; justify-content: space-between; color: #9aa6a1; font-size: 14px; letter-spacing: .12em; }
</style>
<main>
    <div class="mono eyebrow">INTERACTIVE GPU PARTICLE FIELD</div>
    <h1>Quantum<br>Singularity</h1>
    <p>Up to 110,000 GPU particles that follow your hands<br>and pulse with your music, all in the browser.</p>
    <ul class="mono"><li><b>110K</b> GPU particles</li><li><b>MediaPipe</b> hand tracking</li><li><b>Web Audio</b> reactivity</li><li><b>0</b> server functions</li></ul>
    <footer class="mono"><span>THREE.JS · WEBGL 2 · NO BUILD STEP</span><span style="color:#edf1ee">IBRAHIM SALMAN</span></footer>
</main>`;

// Headless Chromium on Linux snaps glyph advances to whole pixels, which squeezes the
// word spaces out of small UI text; turning hinting off keeps the browser's spacing.
const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--font-render-hinting=none']
});
fs.mkdirSync(outDir, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-media-'));

try {
    // One context per shot: the fake clock belongs to the context, so a page opened
    // after the hero would boot with the hero's clock still paused.
    const newContext = async (width, height) => {
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
        context.setDefaultTimeout(300000);
        await context.addInitScript(() => {
            // Returning-visitor state: no welcome card in the shots.
            try { localStorage.setItem('qs_guide_dismissed_v4', '1'); } catch (e) {}
            const getContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (type, attrs) {
                if (type === 'webgl2' || type === 'webgl') attrs = { ...(attrs || {}), preserveDrawingBuffer: true };
                return getContext.call(this, type, attrs);
            };
        });
        return context;
    };

    if (!ONLY || ONLY === 'hero') {
        // 1. Hero loop: the field alone (the canvas holds no HTML interface).
        const context = await newContext(WIDTH, HEIGHT);
        const page = await context.newPage();
        await boot(page, `${BASE}/?quality=${QUALITY}`);
        for (let i = 0; i < WARMUP_S * FPS; i++) await step(page);

        const total = Math.round(CAPTURE_S * FPS);
        const started = Date.now();
        let next = 0;
        for (let i = 0; i < total; i++) {
            const t = i / FPS;
            while (next < SCRIPT.length && SCRIPT[next].at <= t) {
                const { key, palette } = SCRIPT[next++];
                await page.keyboard.press(key);
                await page.evaluate((p) => document.querySelector(`.swatch[data-pal="${p}"]`).click(), palette);
            }
            await step(page);
            await grab(page, path.join(work, `f${String(i).padStart(4, '0')}.png`));
            if (i % 12 === 0) {
                const eta = ((Date.now() - started) / (i + 1)) * (total - i - 1) / 60000;
                process.stdout.write(`frame ${i + 1}/${total}, about ${eta.toFixed(0)} min left\n`);
            }
        }
        await context.close();

        // Encode. Build a lossless master of the loop, then derive the formats.
        const master = path.join(work, 'loop.mkv');
        ffmpeg(['-framerate', String(FPS), '-i', path.join(work, 'f%04d.png'), '-filter_complex',
            `[0]split[a][b];` +
            `[a]trim=start=${FADE_S}:end=${CAPTURE_S},setpts=PTS-STARTPTS[body];` +
            `[b]trim=start=0:end=${FADE_S},setpts=PTS-STARTPTS[head];` +
            `[body][head]xfade=transition=fade:duration=${FADE_S}:offset=${LOOP_S - FADE_S}[v]`,
            '-map', '[v]', '-c:v', 'ffv1', master]);
        // Keep the lossless master to try other encodes without re-rendering.
        if (process.env.QS_KEEP_MASTER) fs.copyFileSync(master, process.env.QS_KEEP_MASTER);

        const mp4 = path.join(outDir, 'hero.mp4');
        ffmpeg(['-i', master, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high',
            '-crf', '30', '-preset', 'veryslow', '-tune', 'film', '-movflags', '+faststart', mp4]);
        const webm = path.join(outDir, 'hero.webm');
        ffmpeg(['-i', master, '-an', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-b:v', '0', '-crf', '44',
            '-row-mt', '1', '-deadline', 'good', '-cpu-used', '1', webm]);
        const poster = path.join(outDir, 'hero-poster.webp');
        ffmpeg(['-ss', String(POSTER_S), '-i', master, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '86', poster]);

        const palette = path.join(work, 'palette.png');
        // Particle fields are close to noise, which GIF compresses badly; width, frame
        // rate and palette are what keep this near 4 MB.
        const gifScale = 'fps=10,scale=480:-1:flags=lanczos';
        ffmpeg(['-i', master, '-vf', `${gifScale},palettegen=max_colors=96:stats_mode=diff`, palette]);
        ffmpeg(['-i', master, '-i', palette, '-lavfi',
            `${gifScale}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`, '-loop', '0',
            path.join(outDir, 'hero.gif')]);
    }

    if (!ONLY || ONLY === 'interface') {
        // 2. Interface still, with the controls visible. The clock stays paused: once
        // it runs, the real-time render loop starves the software rasteriser and the
        // screenshot never gets a frame. A DevTools capture reads the compositor's
        // current output, which already holds the last WebGL frame.
        const context = await newContext(1440, 900);
        const ui = await context.newPage();
        await boot(ui, `${BASE}/?quality=${QUALITY}`);
        for (let i = 0; i < UI_WARMUP_S * FPS; i++) await step(ui);
        for (let i = 0; i < 120 && !(await ui.evaluate(() => document.fonts.status === 'loaded')); i++) {
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        // The frame counter divides frames by simulated time, so here it reports the
        // capture rate, not the app's. Show its unmeasured state rather than either.
        await ui.evaluate(() => {
            const fps = document.getElementById('hud-fps');
            fps.textContent = 'FPS: --';
            fps.style.color = '';
        });
        const cdp = await context.newCDPSession(ui);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, 'interface.png'), Buffer.from(data, 'base64'));
        await context.close();
    }

    if (!ONLY || ONLY === 'card') {
        // 3. Social card: the field, rendered wide and cropped so the hole sits right of
        // the text, under a plain HTML overlay.
        const context = await newContext(1740, 630);
        const page = await context.newPage();
        await boot(page, `${BASE}/?quality=${QUALITY}`);
        for (let i = 0; i < 6 * FPS; i++) await step(page);
        const field = await page.evaluate(() => document.querySelector('canvas.webgl-canvas').toDataURL('image/png'));
        await context.close();
        const card = await (await browser.newContext({ viewport: { width: 1200, height: 630 } })).newPage();
        await card.setContent(cardHtml(field), { waitUntil: 'networkidle' });
        await card.evaluate(() => document.fonts.ready);
        await card.screenshot({ path: path.join(root, 'og-image.jpg'), type: 'jpeg', quality: 88 });
        console.log(`og-image.jpg      ${size(path.join(root, 'og-image.jpg'))}`);
    }

    for (const f of ['hero.mp4', 'hero.webm', 'hero-poster.webp', 'hero.gif', 'interface.png']) {
        if (!fs.existsSync(path.join(outDir, f))) continue;
        console.log(`${f.padEnd(17)} ${size(path.join(outDir, f))}`);
    }
} finally {
    await browser.close();
    fs.rmSync(work, { recursive: true, force: true });
}

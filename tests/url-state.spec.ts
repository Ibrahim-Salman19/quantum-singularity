import { test, expect } from '@playwright/test';

test.describe('URL hash state serialization', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.addInitScript(() => {
            try { localStorage.setItem('qs_guide_dismissed_v4', '1'); } catch (e) {}
        });
    });

    test('reads chaos from hash on load', async ({ page }) => {
        await page.goto('/#ch=1.50&sc=30');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        const chaos = await page.inputValue('#chaos');
        expect(parseFloat(chaos)).toBeCloseTo(1.5, 1);
        const scale = await page.inputValue('#scale');
        expect(parseFloat(scale)).toBeCloseTo(30, 1);
    });

    test('reads topology from hash and morphs to it', async ({ page }) => {
        await page.goto('/#t=2');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        await expect(page.locator('#info-title')).toContainText('Tesseract', { timeout: 5000 });
    });

    test('invalid hash values are silently ignored (no crash)', async ({ page }) => {
        await page.goto('/#ch=NOTANUMBER&t=999&p=-1');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        // Chaos should still be at its default (0.18)
        const chaos = await page.inputValue('#chaos');
        expect(parseFloat(chaos)).toBeCloseTo(0.18, 1);
    });

    test('__qsState.serialize() returns a parseable hash string', async ({ page }) => {
        await page.goto('/');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        const hash = await page.evaluate(() => (window as any).__qsState.serialize());
        expect(hash).toContain('t=');
        expect(hash).toContain('ch=');
        expect(hash).toContain('bl=');
        // All values should be numeric
        const params = new URLSearchParams(hash);
        for (const [, v] of params) {
            expect(isNaN(Number(v))).toBe(false);
        }
    });

    test('C key copies a parseable URL hash to clipboard', async ({ page, context }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await page.goto('/');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        await page.keyboard.press('c');
        await page.waitForTimeout(250);
        const text = await page.evaluate(() => navigator.clipboard.readText());
        expect(text).toContain('#t=');
        expect(text).toContain('ch=');
        const url = new URL(text);
        const params = new URLSearchParams(url.hash.replace(/^#/, ''));
        expect(params.get('t')).not.toBeNull();
    });

    test('C key confirms the copy, and the message goes away', async ({ page, context }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await page.goto('/');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        await page.keyboard.press('c');
        await expect(page.locator('#toast')).toHaveText('Link copied', { timeout: 5000 });
        await expect(page.locator('#toast')).toHaveClass(/visible/);
        // Emptied as well as hidden, so that the next copy is announced again.
        await expect(page.locator('#toast')).not.toHaveClass(/visible/, { timeout: 8000 });
        await expect(page.locator('#toast')).toHaveText('');
    });

    test('REGRESSION: a blocked clipboard is not reported as a copy', async ({ page }) => {
        // The HUD used to say "Link copied!" whether or not anything was copied.
        await page.addInitScript(() => {
            navigator.clipboard.writeText = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
        });
        await page.goto('/#ch=1.50');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        await page.keyboard.press('3');
        await expect(page.locator('#info-title')).toContainText('Tesseract', { timeout: 5000 });
        await page.keyboard.press('c');
        await expect(page.locator('#toast')).toContainText('address bar', { timeout: 5000 });
        // The link has to be somewhere the visitor can still take it from.
        const params = new URLSearchParams(new URL(page.url()).hash.slice(1));
        expect(Number(params.get('ch'))).toBeCloseTo(1.5, 1);
        expect(Number(params.get('t'))).toBeGreaterThan(0);
    });

    test('REGRESSION: opening a shared link in a tab that already shows the site applies it', async ({ page }) => {
        await page.goto('/');
        await page.waitForFunction(() => (window as any).__qsReady === true);
        await page.evaluate(() => { location.hash = 't=2&ch=1.20&p=3'; });
        await expect(page.locator('#info-title')).toContainText('Tesseract', { timeout: 5000 });
        expect(Number(await page.inputValue('#chaos'))).toBeCloseTo(1.2, 1);
        await expect(page.locator('.swatch[data-pal="3"]')).toHaveAttribute('aria-pressed', 'true');
    });
});

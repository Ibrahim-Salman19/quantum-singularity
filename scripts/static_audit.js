/**
 * Static audit: fast, dependency-free checks that catch the failure modes a
 * no-build-step project is most exposed to. There is no bundler to fail on a bad
 * import, no type checker, and no linker for DOM IDs, so these run before any
 * browser test and in under a second.
 *
 * Usage: node scripts/static_audit.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(rootDir, rel));

function walk(dir, ext) {
    const out = [];
    for (const entry of fs.readdirSync(path.join(rootDir, dir), { withFileTypes: true })) {
        const rel = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(rel, ext));
        else if (rel.endsWith(ext)) out.push(rel);
    }
    return out.sort();
}

const html = read('index.html');
const srcFiles = walk('src', '.js');
const srcText = Object.fromEntries(srcFiles.map((f) => [f, read(f)]));
const allSource = html + '\n' + Object.values(srcText).join('\n');

let failed = 0;
function check(name, fn) {
    try {
        const detail = fn();
        console.log(`✔ ${name}${detail ? ` (${detail})` : ''}`);
    } catch (err) {
        console.error(`✘ ${name}: ${err.message}`);
        failed++;
    }
}

console.log('=== QUANTUM SINGULARITY STATIC AUDIT ===\n');

// 1. The page loads external modules only: inline module code would bypass the
//    syntax check below and the module graph check, and blocks a stricter CSP.
check('Module entry points', () => {
    const inline = [...html.matchAll(/<script type="module"(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
    if (inline.some((m) => m[1].trim())) throw new Error('index.html contains an inline module script');
    for (const [re, rel] of [[/<script type="module" src="([^"]+)"/, 'module script'], [/<link rel="stylesheet" href="(?!https?:)([^"]+)"/, 'local stylesheet']]) {
        const m = html.match(re);
        if (!m) throw new Error(`index.html has no ${rel}`);
        if (!exists(m[1])) throw new Error(`${rel} ${m[1]} does not exist`);
    }
    return 'src/main.js, src/styles.css';
});

// 2. Every JS file parses.
check('JavaScript syntax', () => {
    const files = [...srcFiles, ...walk('scripts', '.js'), ...walk('scripts', '.mjs'), ...walk('tests', '.mjs'), ...walk('tests/unit', '.js'), 'playwright.config.js'];
    for (const f of files) {
        try {
            execFileSync(process.execPath, ['--check', path.join(rootDir, f)], { stdio: 'pipe' });
        } catch (err) {
            throw new Error(`${f}\n${String(err.stderr || err.message).trim()}`);
        }
    }
    return `${files.length} files`;
});

// 3. Relative imports resolve, and every named import is actually exported.
//    In the browser a missing named export is a SyntaxError that kills the whole
//    module graph at load: exactly what a bundler would have caught.
check('Module graph (imports resolve, named exports exist)', () => {
    const exportsOf = (text) => {
        const names = new Set();
        for (const m of text.matchAll(/export\s+(?:const|let|var|function\*?|async\s+function|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
        for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) {
            for (const part of m[1].split(',')) {
                const name = part.trim().split(/\s+as\s+/).pop();
                if (name) names.add(name);
            }
        }
        return names;
    };
    let edges = 0;
    for (const [file, text] of Object.entries(srcText)) {
        for (const m of text.matchAll(/import\s*(?:\{([^}]*)\}\s*from\s*)?['"](\.{1,2}\/[^'"]+)['"]/g)) {
            const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[2]));
            if (!(target in srcText)) throw new Error(`${file} imports ${m[2]}, which does not exist`);
            const available = exportsOf(srcText[target]);
            for (const part of (m[1] || '').split(',')) {
                const name = part.trim().split(/\s+as\s+/)[0];
                if (name && !available.has(name)) throw new Error(`${file} imports { ${name} } from ${m[2]}, which does not export it`);
            }
            edges++;
        }
    }
    return `${srcFiles.length} modules, ${edges} imports`;
});

// 4. DOM integrity.
check('Unique DOM IDs', () => {
    const ids = [...html.matchAll(/\sid=["']([^"']+)["']/g)].map((m) => m[1]);
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dupes.length) throw new Error(`duplicate IDs: ${[...new Set(dupes)].join(', ')}`);
    return `${ids.length} IDs`;
});

check('Every getElementById() target exists', () => {
    const known = new Set([...html.matchAll(/\sid=["']([^"']+)["']/g)].map((m) => m[1]));
    // Sliders are built at runtime: mkSlider(container, id, ...) creates #id and #id-v.
    for (const m of srcText['src/main.js'].matchAll(/mkSlider\(\s*'[^']+'\s*,\s*'([^']+)'/g)) {
        known.add(m[1]);
        known.add(`${m[1]}-v`);
    }
    const refs = new Set();
    for (const text of Object.values(srcText)) {
        for (const m of text.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)) refs.add(m[1]);
    }
    const missing = [...refs].filter((id) => !known.has(id));
    if (missing.length) throw new Error(`no element for: ${missing.join(', ')}`);
    return `${refs.size} references`;
});

// 5. Subresource Integrity covers every library module the page can load. Three.js is
//    served from vendor/, so its hashes are recomputed from the files; a stale one would
//    leave the browser refusing the module and the page stuck on "Loading".
check('Library integrity (vendored Three.js, MediaPipe mirrors)', () => {
    const mapMatch = html.match(/<script type="importmap">([\s\S]*?)<\/script>/);
    if (!mapMatch) throw new Error('no <script type="importmap"> block');
    const { imports = {}, integrity = {} } = JSON.parse(mapMatch[1]);
    const hashPattern = /^sha384-[A-Za-z0-9+/]{64}={0,2}$/;
    const sri = (rel) => `sha384-${createHash('sha384').update(fs.readFileSync(path.join(rootDir, rel))).digest('base64')}`;
    for (const [url, hash] of Object.entries(integrity)) {
        if (!hashPattern.test(hash)) throw new Error(`malformed integrity hash for ${url}`);
        if (/^https:/.test(url)) continue;
        if (!exists(url)) throw new Error(`integrity lists ${url}, which does not exist`);
        if (sri(url) !== hash) throw new Error(`${url} does not match its integrity hash: run npm run vendor`);
    }

    // Walk the real graph from src/main.js: the browser loads transitive files too
    // (three.core.min.js, Pass.js, the shader files), and each one needs a hash.
    const resolve = (specifier, from) => {
        if (specifier.startsWith('.')) return `./${path.posix.join(path.posix.dirname(from), specifier)}`;
        if (Object.hasOwn(imports, specifier)) return imports[specifier];
        const prefix = Object.keys(imports).find((key) => key.endsWith('/') && specifier.startsWith(key));
        if (!prefix) throw new Error(`${from} imports "${specifier}", which the import map does not define`);
        return imports[prefix] + specifier.slice(prefix.length);
    };
    const queue = [...srcText['src/main.js'].matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => resolve(m[1], 'src/main.js'));
    const loaded = new Set();
    while (queue.length) {
        const url = queue.shift();
        if (loaded.has(url)) continue;
        loaded.add(url);
        if (!Object.hasOwn(integrity, url)) throw new Error(`${url} is loaded without an integrity hash: run npm run vendor`);
        for (const m of read(url).matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) queue.push(resolve(m[1], url));
    }
    if (!loaded.size) throw new Error('src/main.js loads no library modules');
    const shipped = walk('vendor', '.js').map((rel) => `./${rel}`);
    const unused = shipped.filter((url) => !loaded.has(url));
    if (unused.length) throw new Error(`vendored but never loaded: ${unused.join(', ')}`);

    // A preload whose integrity differs from the import map's is discarded and the file
    // is downloaded twice.
    for (const [, href, attrs] of html.matchAll(/<link rel="modulepreload" href="(vendor\/[^"]+)"([^>]*)>/g)) {
        if (attrs.match(/integrity="([^"]+)"/)?.[1] !== integrity[`./${href}`]) throw new Error(`preload of ${href} does not carry the import map's integrity`);
    }

    // Once `npm ci` has run, the committed copy must equal the pinned npm release.
    let provenance = 'not compared with npm (three is not installed)';
    if (exists('node_modules/three/package.json')) {
        const { version } = JSON.parse(read('node_modules/three/package.json'));
        if (!shipped.every((url) => url.startsWith(`./vendor/three-${version}/`))) throw new Error(`vendor/ is not Three.js ${version}: run npm run vendor`);
        for (const url of shipped) {
            const inner = url.slice(`./vendor/three-${version}/`.length);
            const original = inner.startsWith('addons/') ? `examples/jsm/${inner.slice('addons/'.length)}` : `build/${inner}`;
            if (sri(url) !== sri(`node_modules/three/${original}`)) throw new Error(`${url} differs from three@${version}`);
        }
        provenance = `identical to three@${version}`;
    }

    // The MediaPipe mirrors are built from template literals; check them explicitly.
    const mp = srcText['src/gesture/engine.js'].match(/const MP_VERSION = '([^']+)'/)?.[1];
    if (!mp) throw new Error('MP_VERSION not found in src/gesture/engine.js');
    for (const origin of ['https://cdn.jsdelivr.net/npm', 'https://unpkg.com']) {
        const url = `${origin}/@mediapipe/tasks-vision@${mp}/vision_bundle.mjs`;
        if (!Object.hasOwn(integrity, url)) throw new Error(`MediaPipe bundle ${url} has no integrity entry`);
    }
    return `${loaded.size} vendored files, ${provenance}, MediaPipe ${mp}`;
});

// The script decides whether the controls are a drawer; the stylesheet draws it. When
// their breakpoints differed, tablets got neither the panel nor the button to open it.
check('Compact layout breakpoints (main.js matches styles.css)', () => {
    const styles = read('src/styles.css');
    return ['compactLayout', 'sheetLayout'].map((name) => {
        const query = srcText['src/main.js'].match(new RegExp(`${name} = matchMedia\\('([^']+)'\\)`))?.[1];
        if (!query) throw new Error(`${name} query not found in src/main.js`);
        if (!styles.includes(`@media ${query} {`)) throw new Error(`styles.css has no "@media ${query}" block`);
        return query;
    }).join(' and ');
});

// The browser suite is split across two CI jobs by listing files, so a new spec that is
// not added to either list would never run. The documented counts are compared with each
// other only: the true ones need the test runners, which this script does without.
check('Test wiring (every spec runs in CI, documented counts agree)', () => {
    const { scripts } = JSON.parse(read('package.json'));
    const ci = `${scripts['test:fast']} ${scripts['test:gpu']}`.split(' ');
    const specs = walk('tests', '.spec.ts');
    const missing = specs.filter((spec) => !ci.includes(spec));
    if (missing.length) throw new Error(`not in test:fast or test:gpu: ${missing.join(', ')}`);
    const found = [];
    for (const [kind, pattern] of [
        ['unit', /\b(\d+) (?:Node )?unit tests|`node --test`, (\d+) tests/g],
        ['browser', /\b(\d+)(?:<\/span><span>| )(?:Playwright (?:browser )?|browser )tests|Playwright, (\d+) tests/g]
    ]) {
        const counts = new Map();
        for (const file of ['README.md', 'ARCHITECTURE.md', 'VALIDATION.md', 'llms.txt', 'llms-full.txt', 'index.html']) {
            for (const m of read(file).matchAll(pattern)) counts.set(m[1] || m[2], [...(counts.get(m[1] || m[2]) || []), file]);
        }
        if (counts.size > 1) throw new Error(`${kind} test counts differ: ${[...counts].map(([n, files]) => `${n} in ${[...new Set(files)].join(', ')}`).join('; ')}`);
        found.push(`${[...counts.keys()][0]} ${kind}`);
    }
    return `${specs.length} spec files; ${found.join(', ')}`;
});

// 6. Topology count agrees across the slider, keyboard, info table, share links.
check('Topology consistency (6 topologies)', () => {
    const main = srcText['src/main.js'];
    if (!/mkSlider\('cg-shape',\s*'shape',\s*'Morph Topology',\s*0,\s*5\b/.test(main)) throw new Error('topology slider max is not 5');
    for (let k = 1; k <= 6; k++) {
        if (!new RegExp(`case '${k}':\\s*morphShapeTo\\(${k - 1}\\)`).test(main)) throw new Error(`key '${k}' is not bound to morphShapeTo(${k - 1})`);
    }
    const info = main.match(/const SHAPE_INFO = \[([\s\S]*?)\n\];/);
    if (!info) throw new Error('SHAPE_INFO not found');
    const count = (info[1].match(/^\s*\[/gm) || []).length;
    if (count !== 6) throw new Error(`SHAPE_INFO has ${count} entries`);
    if (!main.includes('clamp(target, 0, 5)')) throw new Error('morphShapeTo does not clamp to [0, 5]');
    if (!/TOPOLOGY_COUNT = 6\b/.test(srcText['src/state/share-link.js'])) throw new Error('share-link TOPOLOGY_COUNT is not 6');
    return 'slider, keys 1-6, SHAPE_INFO, clamp, share links';
});

// 7. Deployment: every asset the page or the crawler files reference is shipped.
//    .vercelignore once excluded *.md while llms.txt linked to the docs, so the
//    published documentation links all returned 404.
check('Deploy set (referenced files exist and are not .vercelignored)', () => {
    const ignore = read('.vercelignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const toRegex = (glob) => new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '(/|$)');
    const ignored = (rel) => ignore.some((g) => toRegex(g.replace(/^\/|\/$/g, '')).test(rel));

    const site = JSON.parse(read('package.json')).homepage.replace(/\/$/, '');
    const refs = new Set();
    for (const m of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
        if (!/^(https?:|data:|mailto:|#|\/\/)/.test(m[1])) refs.add(m[1].replace(/^\.?\//, ''));
    }
    for (const file of ['llms.txt', 'llms-full.txt', 'robots.txt', 'sitemap.xml', 'index.html']) {
        for (const m of read(file).matchAll(new RegExp(site.replace(/[.]/g, '\\.') + '/([A-Za-z0-9._/-]+)', 'g'))) refs.add(m[1]);
    }
    const manifest = JSON.parse(read('manifest.json'));
    for (const icon of manifest.icons || []) refs.add(icon.src.replace(/^\.?\//, ''));

    for (const rel of refs) {
        if (!exists(rel)) throw new Error(`${rel} is referenced but does not exist`);
        if (ignored(rel)) throw new Error(`${rel} is referenced but excluded by .vercelignore`);
    }
    const modules = [...srcFiles, ...walk('vendor', '.js')];
    for (const rel of modules) if (ignored(rel)) throw new Error(`${rel} is excluded by .vercelignore`);
    return `${refs.size} referenced files + ${modules.length} modules`;
});

// 8. Hosting config and crawler files.
check('vercel.json headers', () => {
    const cfg = JSON.parse(read('vercel.json'));
    if (!Array.isArray(cfg.headers)) throw new Error('missing headers array');
    const global = cfg.headers.find((h) => h.source === '/(.*)');
    const keys = new Set((global?.headers || []).map((h) => h.key));
    for (const k of ['Content-Security-Policy', 'Strict-Transport-Security', 'X-Content-Type-Options', 'Permissions-Policy']) {
        if (!keys.has(k)) throw new Error(`global headers missing ${k}`);
    }
    for (const h of cfg.headers) {
        const files = h.source.match(/^\/\(([^)]+)\)$/)?.[1];
        if (!files || files === '.*') continue;
        for (const f of files.split('|')) if (!exists(f)) throw new Error(`header rule targets ${f}, which does not exist`);
    }
    return 'CSP, HSTS, nosniff, Permissions-Policy';
});

check('Strict CSP (no inline script without a pinned hash)', () => {
    // script-src carries no 'unsafe-inline'. The only executable inline script is
    // the import map, allowed by its SHA-256. Editing the import map without
    // updating vercel.json would blank the production site while every local test
    // still passed (the dev server sends no CSP), so the hash is enforced here.
    const csp = JSON.parse(read('vercel.json')).headers
        .find((h) => h.source === '/(.*)').headers
        .find((h) => h.key === 'Content-Security-Policy').value;
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src ')) || '';
    if (scriptSrc.includes("'unsafe-inline'")) throw new Error("script-src allows 'unsafe-inline'");
    if (/'unsafe-eval'/.test(scriptSrc)) throw new Error("script-src allows 'unsafe-eval'");
    const allowed = new Set([...scriptSrc.matchAll(/'sha256-([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]));
    let hashed = 0;
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
        const [, attrs, body] = m;
        if (/\bsrc=/.test(attrs) || /type="application\/ld\+json"/.test(attrs)) continue;
        const digest = createHash('sha256').update(body, 'utf8').digest('base64');
        if (!allowed.has(digest)) {
            throw new Error(`inline <script${attrs}> is not allowed by the CSP; add 'sha256-${digest}' to script-src`);
        }
        hashed++;
    }
    const handler = html.match(/<[a-z][^>]*\son[a-z]+\s*=\s*["'][^>]*>/i);
    if (handler) throw new Error(`inline event handler would be blocked by the CSP: ${handler[0].slice(0, 80)}`);
    if (/javascript:/i.test(html)) throw new Error('javascript: URL would be blocked by the CSP');
    return `${hashed} inline script pinned by hash, 0 inline handlers`;
});

check('robots.txt, sitemap, manifest and icons', () => {
    if (!read('robots.txt').includes('User-agent: *')) throw new Error('robots.txt has no User-agent: * rule');
    const manifest = JSON.parse(read('manifest.json'));
    for (const field of ['name', 'short_name', 'start_url', 'display', 'icons']) {
        if (!(field in manifest)) throw new Error(`manifest.json missing "${field}"`);
    }
    for (const rel of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'og-image.jpg', 'sitemap.xml']) {
        if (!exists(rel)) throw new Error(`missing ${rel}`);
    }
    if (!html.includes('rel="manifest"')) throw new Error('index.html does not link the manifest');
    if (!html.includes('rel="apple-touch-icon"')) throw new Error('index.html does not link an apple-touch-icon');
});

if (failed) {
    console.error(`\nSTATIC AUDIT FAILED (${failed} check${failed === 1 ? '' : 's'})`);
    process.exit(1);
}
console.log('\nALL STATIC AUDIT CHECKS PASSED');

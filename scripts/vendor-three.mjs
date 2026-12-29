/**
 * Copies the Three.js modules this site uses from node_modules into vendor/, then
 * pins their hashes in the import map.
 *
 * The site has no build step, so its 3D library is committed rather than bundled:
 * a page that cannot reach a CDN still runs, and nothing third-party is contacted
 * to show the field. This script is only needed to change the Three.js version:
 *
 *   npm install --save-dev --save-exact three@<version> && npm run vendor
 *
 * It follows the import graph from src/main.js, so transitive files (three.core,
 * Pass.js, the shader files) are copied and hashed too, and rewrites:
 *   - vendor/three-<version>/
 *   - the import map and module preloads in index.html
 *   - the import map's CSP hash in vercel.json
 * `npm run test:static` verifies all of it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.join(root, 'node_modules/three');
if (!fs.existsSync(pkgDir)) {
    console.error('node_modules/three is missing: run npm ci first.');
    process.exit(1);
}
const version = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version;
const outRel = `vendor/three-${version}`;

// Library code ships minified (upstream's own build); the addons only exist as
// readable source.
const LIBRARY = 'build/three.module.min.js';
const ADDONS = 'examples/jsm/';
const toVendorPath = (rel) => rel.startsWith(ADDONS) ? `addons/${rel.slice(ADDONS.length)}` : path.posix.basename(rel);
const toPackagePath = (specifier, from) => {
    if (specifier === 'three') return LIBRARY;
    if (specifier.startsWith('three/addons/')) return ADDONS + specifier.slice('three/addons/'.length);
    if (specifier.startsWith('.')) return path.posix.join(path.posix.dirname(from), specifier);
    throw new Error(`${from} imports "${specifier}", which is outside Three.js`);
};

const main = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
const queue = [...main.matchAll(/import\(\s*'(three(?:\/addons\/[^']+)?)'\s*\)/g)].map((m) => toPackagePath(m[1], ''));
if (!queue.length) throw new Error('src/main.js imports nothing from Three.js');
const files = new Map();
while (queue.length) {
    const rel = queue.shift();
    if (files.has(rel)) continue;
    const bytes = fs.readFileSync(path.join(pkgDir, rel));
    files.set(rel, bytes);
    for (const m of bytes.toString('utf8').matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
        queue.push(toPackagePath(m[1], rel));
    }
}

for (const entry of fs.existsSync(path.join(root, 'vendor')) ? fs.readdirSync(path.join(root, 'vendor')) : []) {
    if (entry.startsWith('three-')) fs.rmSync(path.join(root, 'vendor', entry), { recursive: true });
}
const integrity = {};
for (const [rel, bytes] of [...files].sort(([a], [b]) => toVendorPath(a).localeCompare(toVendorPath(b)))) {
    const target = path.join(root, outRel, toVendorPath(rel));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    integrity[`./${outRel}/${toVendorPath(rel)}`] = `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}
fs.copyFileSync(path.join(pkgDir, 'LICENSE'), path.join(root, outRel, 'LICENSE'));

const htmlPath = path.join(root, 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');
const mapPattern = /(<script type="importmap">)([\s\S]*?)(<\/script>)/;
const current = JSON.parse(html.match(mapPattern)[2]);
// Everything that is not Three.js (the MediaPipe bundles) is kept as it is.
for (const [url, hash] of Object.entries(current.integrity)) if (!/\bthree[@-]/.test(url)) integrity[url] = hash;
const importMap = `\n${JSON.stringify({
    imports: { three: `./${outRel}/${toVendorPath(LIBRARY)}`, 'three/addons/': `./${outRel}/addons/` },
    integrity
}, null, 4)}\n`;
html = html.replace(mapPattern, (_, open, __, close) => open + importMap + close);
// The two large files are preloaded, so they download alongside main.js instead of
// after it. A preload whose integrity differs from the import map's is discarded and
// the file is fetched twice, so the hashes are written here as well.
const preloadPattern = /( *)<link rel="modulepreload" href="vendor\/three-[^>]*>\n(?: *<link rel="modulepreload" href="vendor\/three-[^>]*>\n)*/;
if (!preloadPattern.test(html)) throw new Error('index.html has no Three.js module preload to update');
html = html.replace(preloadPattern, (_, indent) => ['three.module.min.js', 'three.core.min.js']
    .map((name) => `${indent}<link rel="modulepreload" href="${outRel}/${name}" integrity="${integrity[`./${outRel}/${name}`]}">\n`).join(''));
fs.writeFileSync(htmlPath, html);

const vercelPath = path.join(root, 'vercel.json');
const digest = createHash('sha256').update(importMap, 'utf8').digest('base64');
fs.writeFileSync(vercelPath, fs.readFileSync(vercelPath, 'utf8').replace(/'sha256-[A-Za-z0-9+/=]+'/, `'sha256-${digest}'`));

const kb = [...files.values()].reduce((sum, b) => sum + b.length, 0) / 1024;
console.log(`Vendored Three.js ${version}: ${files.size} files, ${Math.round(kb)} KB, into ${outRel}/`);

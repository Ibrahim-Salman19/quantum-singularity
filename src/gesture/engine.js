/**
 * The gesture engine as the page sees it: hand it video frames, get hands back.
 *
 * Loads MediaPipe's gesture recognizer in a worker, or on the page where that is not
 * possible, and settles on the faster of CPU and GPU for this device.
 *
 * @module gesture/engine
 */
import { createDelegateTrial } from './delegate-trial.js';
import { firstWorking, openRecognizer, recognize, withTimeout } from './recognizer.js';

const MP_VERSION = '0.10.35';
const MP_BUNDLES = [
    `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`,
    `https://unpkg.com/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`
];
const MP_WASM_ROOTS = [
    `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`,
    `https://unpkg.com/@mediapipe/tasks-vision@${MP_VERSION}/wasm`
];
const MP_MODEL = 'https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task';
const MP_MODEL_CACHE = `quantum-singularity-mediapipe-${MP_VERSION}`;
const MODEL_TIMEOUT_MS = 15000;
// Covers an 11 MB runtime on a slow phone connection; the hosts are probed separately.
const WORKER_TIMEOUT_MS = 120000;

// ── Model ──────────────────────────────────────────────────────────────────────

// The .task model ships as a TFLite flatbuffer (4-byte size prefix + "TFL3" at
// offset 4) OR, for the newer model zoo bundles, as a nested ZIP archive (outer
// bundle -> inner .task files -> .tflite members) that the MediaPipe WASM runtime
// inflates itself. Both are legitimate, so the poison check accepts either
// signature. This catches the single worst failure mode of the cache layer: a
// captive portal or CDN error page returned with HTTP 200, cached permanently,
// and then handed to MediaPipe as "model bytes" forever after.
const MP_MODEL_MIN_BYTES = 1 << 20; // the float16 recognizer bundle is ~8 MB
function looksLikeTfliteModel(bytes) {
    if (!bytes || bytes.byteLength < MP_MODEL_MIN_BYTES) return false;
    // "TFL3" flatbuffer at offset 4
    if (bytes[4] === 0x54 && bytes[5] === 0x46 && bytes[6] === 0x4C && bytes[7] === 0x33) return true;
    // ZIP local-file header "PK\x03\x04" (offset 0 in a plain archive; this
    // bundle variant carries a 2-byte prefix before the signature)
    for (let i = 0; i <= 2; i++) {
        if (bytes[i] === 0x50 && bytes[i + 1] === 0x4B && bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) return true;
    }
    return false;
}

async function loadModel(onStatus) {
    let cache = null;
    try {
        if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys
                .filter(k => k.startsWith('quantum-singularity-mediapipe-') && k !== MP_MODEL_CACHE)
                .map(k => caches.delete(k)));
            cache = await caches.open(MP_MODEL_CACHE);
            const cached = await cache.match(MP_MODEL);
            if (cached) {
                onStatus('Loading cached gesture model');
                const bytes = new Uint8Array(await cached.arrayBuffer());
                if (looksLikeTfliteModel(bytes)) return bytes;
                // Poisoned entry: evict and fall through to a fresh download.
                console.warn('[NeuralLink] cached gesture model failed validation, refetching');
                try { await cache.delete(MP_MODEL); } catch (_) {}
            }
        }
    } catch (_) { cache = null; }

    onStatus('Downloading gesture model once');
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, MODEL_TIMEOUT_MS);
    try {
        const response = await fetch(MP_MODEL, { cache: 'default', mode: 'cors', signal: controller.signal });
        if (!response.ok) throw new Error(`Gesture model download failed: HTTP ${response.status}`);
        // Read the body to completion first, then write to CacheStorage from the
        // buffer. Cloning the Response and draining both branches concurrently
        // forces the browser to buffer the whole ~8 MB body and serialises the
        // cache write ahead of the bytes we actually need.
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!looksLikeTfliteModel(bytes)) {
            throw new Error('Gesture model response was not a valid TFLite model');
        }
        if (cache) {
            try {
                await cache.put(MP_MODEL, new Response(bytes, {
                    headers: { 'Content-Type': 'application/octet-stream' }
                }));
            } catch (_) {}
        }
        return bytes;
    } catch (error) {
        if (timedOut) {
            const timeoutError = new Error('Gesture model network request timed out');
            timeoutError.name = 'TimeoutError';
            throw timeoutError;
        }
        throw error;
    } finally { clearTimeout(timer); }
}

// ── Where it runs ──────────────────────────────────────────────────────────────

/** The integrity hashes the page's import map holds, for the worker, which has no map. */
function integrityOf(url) {
    try {
        return JSON.parse(document.querySelector('script[type="importmap"]').textContent).integrity[url];
    } catch (_) { return undefined; }
}

async function openWorker(model, delegate) {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    const waiting = new Map();
    let nextId = 0;
    const failAll = (error) => { for (const { reject } of waiting.values()) reject(error); waiting.clear(); };
    worker.onmessage = ({ data }) => {
        const call = waiting.get(data.id);
        if (!call) return;
        waiting.delete(data.id);
        if (data.error) call.reject(Object.assign(new Error(data.error.message), { name: data.error.name }));
        else call.resolve(data.result);
    };
    worker.onerror = (event) => failAll(new Error(event.message || 'Gesture worker failed'));
    const ask = (message, transfer) => new Promise((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        worker.postMessage({ ...message, id }, transfer);
    });
    const close = () => { worker.terminate(); failAll(new DOMException('Gesture engine closed', 'AbortError')); };
    try {
        await withTimeout(ask({
            type: 'open', delegate, model, wasmRoots: MP_WASM_ROOTS,
            bundles: MP_BUNDLES.map((url) => ({ url, integrity: integrityOf(url) }))
        }), 'Gesture worker', WORKER_TIMEOUT_MS);
    } catch (error) { close(); throw error; }
    return {
        place: 'worker', delegate, close,
        async recognize(video, timestamp, covered) {
            const frame = await createImageBitmap(video);
            return ask({ type: 'frame', frame, timestamp, covered }, [frame]);
        }
    };
}

async function openOnPage(model, delegates) {
    const library = await firstWorking(MP_BUNDLES.map((url) =>
        () => withTimeout(import(url), 'MediaPipe module', 10000)));
    const { recognizer, delegate } = await openRecognizer({ library, wasmRoots: MP_WASM_ROOTS, model, delegates, asModule: false });
    return {
        place: 'page', delegate,
        close() { try { recognizer.close(); } catch (_) {} },
        async recognize(video, timestamp, covered) { return recognize(recognizer, video, timestamp, covered); }
    };
}

/**
 * @param {object} o
 * @param {string[]} o.delegates 'GPU' and 'CPU', in order of preference
 * @param {(text:string) => void} o.onStatus
 * @param {(engine:object) => void} o.onChange called when it starts running elsewhere
 */
export async function createGestureEngine({ delegates, onStatus, onChange }) {
    const model = await loadModel(onStatus);
    onStatus('Loading gesture engine');
    let runner = await firstWorking([
        ...delegates.map((delegate) => () => openWorker(model, delegate)),
        () => openOnPage(model, delegates)
    ], (error) => console.warn('[NeuralLink] gesture engine start-up', error));

    // Only worth timing when the first choice is the one running.
    const trial = createDelegateTrial(runner.place === 'worker' && runner.delegate === delegates[0] ? delegates : [runner.delegate]);
    let busy = false, closed = false;

    // Opened beside the one in use, which keeps answering until the other is ready.
    async function changeTo(delegate) {
        try {
            const next = await openWorker(model, delegate);
            if (closed) { next.close(); return; }
            const previous = runner;
            runner = next;
            previous.close();
            onChange?.(engine);
        } catch (error) {
            trial.abandon();
            console.warn(`[NeuralLink] could not change to ${delegate}`, error);
        }
    }

    const engine = {
        get place() { return runner.place; },
        get delegate() { return runner.delegate; },
        /** A frame is being read. Frames offered meanwhile are better dropped than queued. */
        get busy() { return busy; },
        async recognize(video, timestamp, covered) {
            busy = true;
            const used = runner;
            try {
                const result = await used.recognize(video, timestamp, covered);
                const next = used === runner ? trial.record(result.ms) : null;
                if (next) void changeTo(next);
                return result;
            } finally { busy = false; }
        },
        close() { closed = true; runner.close(); }
    };
    return engine;
}

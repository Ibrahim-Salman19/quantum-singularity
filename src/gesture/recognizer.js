/**
 * Opens MediaPipe's gesture recognizer and feeds it frames.
 *
 * Shared by the worker, where this normally runs, and the page, which does the same work
 * itself on browsers that cannot run it in a worker.
 *
 * @module gesture/recognizer
 */

const LOADER_TIMEOUT_MS = 12000;

/** Reject when `promise` takes longer than `timeoutMs`. */
export function withTimeout(promise, label, timeoutMs) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`${label} timed out`);
            error.name = 'TimeoutError';
            reject(error);
        }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The first of `attempts` that succeeds, tried in order. */
export async function firstWorking(attempts, onFailure) {
    let lastError = null;
    for (const attempt of attempts) {
        try {
            return await attempt();
        } catch (error) {
            // A script that fails to load rejects with a bare Event.
            lastError = error instanceof Error ? error : new Error('MediaPipe WASM runtime could not be loaded');
            onFailure?.(lastError);
        }
    }
    throw lastError ?? new Error('Nothing to try');
}

// createFromOptions() has no timeout, so a host that hangs would hold the camera in
// "starting" for good. The loader script is small and is then reused from the HTTP cache.
async function probe(loaderUrl) {
    const controller = new AbortController();
    try {
        await withTimeout(fetch(loaderUrl, { mode: 'cors', signal: controller.signal }).then((response) => {
            if (!response.ok) throw new Error(`MediaPipe WASM runtime: HTTP ${response.status}`);
            return response.arrayBuffer();
        }), 'MediaPipe WASM runtime', LOADER_TIMEOUT_MS);
    } finally { controller.abort(); }
}

/**
 * @param {object} o
 * @param {{GestureRecognizer: object, FilesetResolver: object}} o.library
 * @param {string[]} o.wasmRoots mirrors, in order of preference
 * @param {Uint8Array} o.model
 * @param {string[]} o.delegates 'GPU' and 'CPU', in order of preference
 * @param {boolean} o.asModule load the runtime as an ES module, which a module worker needs
 * @returns {Promise<{recognizer: object, delegate: string}>}
 */
export function openRecognizer({ library, wasmRoots, model, delegates, asModule }) {
    const warn = (what) => (error) => console.warn(`[NeuralLink] ${what} unavailable`, error);
    // forVisionTasks() only builds file names; the runtime is downloaded inside
    // createFromOptions(). Each mirror therefore has to be tried through that call.
    return firstWorking(wasmRoots.map((root) => async () => {
        const files = await library.FilesetResolver.forVisionTasks(root, asModule);
        await probe(files.wasmLoaderPath);
        return firstWorking(delegates.map((delegate) => async () => ({
            delegate,
            recognizer: await library.GestureRecognizer.createFromOptions(files, {
                runningMode: 'VIDEO',
                numHands: 1,    // see attention.js
                // Low, because a hand far away or against the light scores low. What is not a
                // hand is then turned down by the presence check.
                minHandDetectionConfidence: 0.30,
                minHandPresenceConfidence: 0.50,
                minTrackingConfidence: 0.50,
                cannedGesturesClassifierOptions: { maxResults: -1, scoreThreshold: 0 },
                // MediaPipe may take ownership of the buffer it is handed, so every
                // attempt gets its own copy.
                baseOptions: { modelAssetBuffer: model.slice(), delegate }
            })
        })), warn(`${delegates.join('/')} delegate`));
    }), warn('gesture engine'));
}

let scratch = null;

/** The frame with one area painted over, for the recognizer to look past. */
function coverArea(frame, area) {
    const width = frame.videoWidth || frame.width, height = frame.videoHeight || frame.height;
    if (!scratch) {
        const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : document.createElement('canvas');
        scratch = canvas.getContext('2d');
    }
    if (!scratch) return frame;
    const { canvas } = scratch;
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    scratch.drawImage(frame, 0, 0, width, height);
    scratch.fillStyle = '#6e6e6e';
    scratch.fillRect(area.x * width, area.y * height, area.width * width, area.height * height);
    return canvas;
}

/**
 * @param {object} recognizer
 * @param {TexImageSource} frame
 * @param {number} timestamp ms, larger than the last
 * @param {{x:number, y:number, width:number, height:number}|null} covered see attention.js
 */
export function recognize(recognizer, frame, timestamp, covered) {
    const started = performance.now();
    const result = recognizer.recognizeForVideo(covered ? coverArea(frame, covered) : frame, timestamp);
    return {
        landmarks: result.landmarks,
        worldLandmarks: result.worldLandmarks,
        gestures: result.gestures,
        ms: performance.now() - started
    };
}

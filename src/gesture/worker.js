/**
 * Runs the gesture recognizer away from the page, so that reading the hand never holds
 * up a frame of the field and the field never holds up the hand.
 *
 * One worker opens one recognizer: MediaPipe's runtime cannot be loaded twice as a module.
 */
import { firstWorking, openRecognizer, recognize, withTimeout } from './recognizer.js';

let recognizer = null;

// Import maps do not reach workers, and with them the library's integrity hash. Fetching
// it with the hash and importing what was fetched keeps the check.
async function importVerified({ url, integrity }) {
    const response = await fetch(url, integrity ? { integrity, mode: 'cors' } : { mode: 'cors' });
    if (!response.ok) throw new Error(`MediaPipe module: HTTP ${response.status}`);
    const local = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: 'text/javascript' }));
    try { return await import(local); } finally { URL.revokeObjectURL(local); }
}

async function open({ bundles, wasmRoots, model, delegate }) {
    const library = await firstWorking(bundles.map((bundle) =>
        () => withTimeout(importVerified(bundle), 'MediaPipe module', 10000)));
    ({ recognizer } = await openRecognizer({ library, wasmRoots, model, delegates: [delegate], asModule: true }));
}

self.onmessage = async ({ data }) => {
    try {
        if (data.type === 'open') {
            await open(data);
            self.postMessage({ id: data.id });
        } else {
            const result = recognize(recognizer, data.frame, data.timestamp, data.covered);
            self.postMessage({ id: data.id, result });
        }
    } catch (error) {
        self.postMessage({ id: data.id, error: { name: error?.name || 'Error', message: String(error?.message || error) } });
    } finally {
        data.frame?.close();
    }
};

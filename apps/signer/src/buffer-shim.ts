// The Stellar SDK and the Explainer use Node's Buffer; provide it in the browser.
import { Buffer } from 'buffer';

(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
export { Buffer };

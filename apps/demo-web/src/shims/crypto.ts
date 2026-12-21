/**
 * The few `node:crypto` functions the product code uses, for the browser build (esbuild alias).
 * SHA-256 comes from @noble/hashes (synchronous, unlike WebCrypto); randomness from WebCrypto.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { Buffer } from 'buffer';

type Enc = 'hex' | 'base64' | 'base64url' | 'utf8';

function encode(bytes: Uint8Array, enc?: Enc): string | Buffer {
  const b = Buffer.from(bytes);
  if (!enc) return b;
  if (enc === 'base64url') return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return b.toString(enc);
}

export function createHash(algorithm: string) {
  if (algorithm !== 'sha256') throw new Error(`demo crypto shim: unsupported hash ${algorithm}`);
  const h = sha256.create();
  const api = {
    update(data: string | Uint8Array) {
      h.update(typeof data === 'string' ? new TextEncoder().encode(data) : data);
      return api;
    },
    digest(enc?: Enc) {
      return encode(h.digest(), enc) as never;
    },
  };
  return api;
}

/** Like Node's randomBytes, including toString('base64url') (the buffer polyfill lacks it). */
export function randomBytes(n: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  const b = Buffer.from(bytes);
  const toString = b.toString.bind(b);
  return Object.assign(b, { toString: (enc?: Enc) => (enc === 'base64url' ? (encode(bytes, 'base64url') as string) : toString(enc)) });
}

export function randomUUID(): string {
  return crypto.randomUUID();
}

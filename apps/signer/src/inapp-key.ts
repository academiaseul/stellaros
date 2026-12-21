/**
 * In-app approver key (architecture §3.2, SPIKE-4): a WebCrypto Ed25519 key pair generated with
 * extractable = false and stored in IndexedDB on the signing origin only. Our own code can ask the
 * browser to sign with it but can never read the private key.
 *
 * Policy reminder: on every vault, all in-app keys together stay below the low/medium thresholds
 * (checker rule C3), so a StellarOS compromise alone can never reach a quorum.
 */
import { StrKey } from '@stellar/stellar-sdk';

/** Set by the production build (build-lib.ts); undefined in tests and in bundles that do not define it. */
declare const __SIGNER_PRODUCTION__: boolean | undefined;
/**
 * The browser database that holds the key. The production signing page uses a neutral name (no
 * codename in a public bundle, D2): its origin starts with no keys. Development and the public demo
 * keep the old name, so keys already made there still load (renaming would orphan them). The typeof
 * guard lets bundles and tests without the define (the demo shell, vitest) use this module.
 */
const DB = typeof __SIGNER_PRODUCTION__ !== 'undefined' && __SIGNER_PRODUCTION__ ? 'signing-keys' : 'stellaros-signer';
const STORE = 'keys';
const ID = 'in-app-approver-key';

export interface InAppKey {
  publicKey: string; // G…
  pair: CryptoKeyPair;
  createdAt: string;
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Resolves once the transaction has committed, so a stored key is really stored. */
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(r.result);
    t.onerror = () => reject(r.error ?? t.error);
    t.onabort = () => reject(t.error ?? r.error);
  });
}

export async function loadKey(): Promise<InAppKey | null> {
  return ((await tx('readonly', (s) => s.get(ID))) as InAppKey | undefined) ?? null;
}

/**
 * Create this device's in-app key. There is one per browser profile and it is NEVER replaced: a key
 * registered to a person (and maybe a signer on a vault) would be lost for good. So this refuses when
 * a key exists, and stores with add(), which fails instead of overwriting if another tab stored one
 * in the meantime. A key whose private part the browser lets us export is refused before it is
 * stored (SPIKE-4 check).
 */
export async function createKey(): Promise<{ key: InAppKey; nonExtractable: true }> {
  if (await loadKey()) throw new Error('this browser already has an in-app key; it is never replaced');
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const exportable = await crypto.subtle.exportKey('pkcs8', pair.privateKey).then(
    () => true,
    () => false,
  );
  if (exportable) throw new Error('the browser allowed exporting the private key; refusing to use it');
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const key: InAppKey = { publicKey: StrKey.encodeEd25519PublicKey(Buffer.from(raw)), pair, createdAt: new Date().toISOString() };
  try {
    await tx('readwrite', (s) => s.add(key, ID));
  } catch (e) {
    if ((e as DOMException | null)?.name === 'ConstraintError') throw new Error('this browser already has an in-app key; it is never replaced');
    throw e;
  }
  return { key, nonExtractable: true };
}

export async function signBytes(key: InAppKey, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.pair.privateKey, new Uint8Array(data)));
}

/** SEP-53: sign SHA-256("Stellar Signed Message:\n" + message). */
export async function sep53SignInApp(key: InAppKey, message: string): Promise<string> {
  const bytes = new TextEncoder().encode(`Stellar Signed Message:\n${message}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Buffer.from(await signBytes(key, digest)).toString('base64');
}

export function ed25519Supported(): Promise<boolean> {
  return crypto.subtle
    .generateKey({ name: 'Ed25519' }, false, ['sign'])
    .then(() => true)
    .catch(() => false);
}

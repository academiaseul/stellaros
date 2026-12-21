import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keyRegistrationMessage, sep53Verify } from '@stellaros/kernel';
import { createKey, loadKey, sep53SignInApp } from '../src/inapp-key.js';

type Handler = (() => void) | null;

/**
 * A minimal in-memory IndexedDB (Node has none): object stores are Maps, and each request settles on
 * a later tick, then its transaction completes or aborts, like the real thing. add() refuses an
 * existing key with a ConstraintError, as browsers do.
 */
function fakeIndexedDB() {
  const stores = new Map<string, Map<IDBValidKey, unknown>>();
  let version = 0;
  const later = (f: () => void) => setTimeout(f, 0);
  const database = {
    createObjectStore(name: string) {
      stores.set(name, new Map());
      return {};
    },
    transaction(name: string) {
      const data = stores.get(name)!;
      const t = { oncomplete: null as Handler, onerror: null as Handler, onabort: null as Handler, error: null as DOMException | null, objectStore: () => store };
      const request = (op: () => unknown) => {
        const r = { result: undefined as unknown, error: null as DOMException | null, onsuccess: null as Handler, onerror: null as Handler };
        later(() => {
          try {
            r.result = op();
            r.onsuccess?.();
            t.oncomplete?.();
          } catch (e) {
            r.error = t.error = e as DOMException;
            r.onerror?.();
            t.onerror?.();
            t.onabort?.();
          }
        });
        return r;
      };
      const store = {
        get: (k: IDBValidKey) => request(() => data.get(k)),
        put: (v: unknown, k: IDBValidKey) => request(() => void data.set(k, v)),
        add: (v: unknown, k: IDBValidKey) =>
          request(() => {
            if (data.has(k)) throw new DOMException('Key already exists in the object store.', 'ConstraintError');
            data.set(k, v);
          }),
      };
      return t;
    },
  };
  const factory = {
    open(_name: string, v: number) {
      const r = { result: database, error: null, onsuccess: null as Handler, onerror: null as Handler, onupgradeneeded: null as Handler };
      later(() => {
        if (version < v) {
          version = v;
          r.onupgradeneeded?.();
        }
        r.onsuccess?.();
      });
      return r;
    },
  };
  return { factory: factory as unknown as IDBFactory, stored: () => [...(stores.get('keys')?.values() ?? [])] as { publicKey: string }[] };
}

let idb: ReturnType<typeof fakeIndexedDB>;
beforeEach(() => {
  idb = fakeIndexedDB();
  vi.stubGlobal('indexedDB', idb.factory);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('signing origin: in-app key', () => {
  it('creates a non-extractable key once, and it signs registration messages the server accepts', async () => {
    expect(await loadKey()).toBeNull();
    const { key, nonExtractable } = await createKey();
    expect(nonExtractable).toBe(true);
    expect((await loadKey())?.publicKey).toBe(key.publicKey);
    const person = '7a1f6a52-3c55-4b0e-9d5c-2f3a6c1b8e01';
    const message = keyRegistrationMessage(person, key.publicKey);
    expect(sep53Verify(key.publicKey, message, await sep53SignInApp(key, message))).toBe(true);
  });

  it('never replaces an existing key', async () => {
    const { key } = await createKey();
    await expect(createKey()).rejects.toThrow(/already has an in-app key/);
    expect(idb.stored().map((k) => k.publicKey)).toEqual([key.publicKey]);
  });

  it('two tabs creating at once: one key is stored, the other creation fails instead of overwriting it', async () => {
    const results = await Promise.allSettled([createKey(), createKey()]);
    const made = results.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof createKey>>>).value.key.publicKey);
    const refused = results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason));
    expect(made).toHaveLength(1);
    expect(refused).toEqual([expect.stringMatching(/already has an in-app key/)]);
    expect(idb.stored().map((k) => k.publicKey)).toEqual(made);
  });

  it('refuses a key whose private part the browser lets us export, before storing anything', async () => {
    const real = crypto.subtle.exportKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'exportKey').mockImplementation(((format: KeyFormat, key: CryptoKey) =>
      format === 'pkcs8' ? Promise.resolve(new ArrayBuffer(48)) : real(format as 'raw', key)) as typeof crypto.subtle.exportKey);
    await expect(createKey()).rejects.toThrow(/allowed exporting the private key/);
    expect(idb.stored()).toEqual([]);
    expect(await loadKey()).toBeNull();
  });
});

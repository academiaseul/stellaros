/**
 * Background worker: the demo's database and "server". PGlite (PostgreSQL in WebAssembly) keeps
 * its data in this browser's IndexedDB, so a visitor can come back and continue. Nothing is sent
 * anywhere.
 *
 * Requests are handled one at a time (like a single database connection) so transactions never
 * interleave. Instead of being polled, the worker tells the page when something changed
 * ({type:'changed', from}): after every successful write, and when it confirms a submitted
 * payment (the step the API's background worker runs).
 */
import { applyMigrations, createPgliteDb } from '@stellaros/db/core';
import migrations from 'demo:migrations';
import { DemoBackend, type DemoRequest, type DemoResponse } from './backend.js';

const DB_NAME = 'treasury-demo'; // IndexedDB name: /pglite/treasury-demo (deleted by Start over)

let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
};

/**
 * PostgreSQL's files (pglite.data, about 6 MB) from the gzipped copy build.ts writes next to it,
 * about 2 MB. Undefined on any problem: then PGlite fetches the plain pglite.data itself.
 */
async function pgliteFiles(): Promise<Blob | undefined> {
  if (!('DecompressionStream' in self)) return undefined;
  try {
    const res = await fetch(new URL('./pglite.data.gz', import.meta.url));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.blob();
    // Still gzip (1f 8b), unless the host already decoded it (Content-Encoding: gzip).
    const head = new Uint8Array(await body.slice(0, 2).arrayBuffer());
    const data = head[0] === 0x1f && head[1] === 0x8b ? await new Response(body.stream().pipeThrough(new DecompressionStream('gzip'))).blob() : body;
    if (data.size !== __PGLITE_DATA_BYTES__) throw new Error(`${data.size} bytes, expected ${__PGLITE_DATA_BYTES__}`);
    return data;
  } catch (e) {
    console.warn(`pglite.data.gz not used (${(e as Error).message}); loading pglite.data`);
    return undefined;
  }
}

const ready = (async () => {
  const fsBundle = await pgliteFiles();
  // Not relaxedDurability: its background IndexedDB syncs raced with ours and threw ErrnoError
  // (possible lost progress). Every query waits for its sync; the page hides that latency.
  const db = await createPgliteDb(`idb://${DB_NAME}`, fsBundle ? { fsBundle } : {});
  await applyMigrations(db, migrations);
  return DemoBackend.open(db);
})();

const changed = (from: string) => postMessage({ type: 'changed', from });

/** Confirm submitted payments now, then a few more times while any are still pending. */
let settling = false;
async function settle(be: DemoBackend) {
  if (settling) return;
  settling = true;
  try {
    for (let i = 0; i < 20; i++) {
      const r = await serial(() => be.tick());
      if (r.finished) changed('tick');
      if (r.checked <= r.finished) break;
      await new Promise((res) => setTimeout(res, 500));
    }
  } finally {
    settling = false;
  }
}

ready.then(
  (be) => {
    postMessage({ type: 'ready' });
    void settle(be); // anything left submitted from a previous visit
  },
  (e: Error) => postMessage({ type: 'fatal', message: e.message }),
);

addEventListener('message', (e: MessageEvent<{ id: number; req: DemoRequest }>) => {
  const { id, req } = e.data;
  void ready
    .then(async (be) => {
      const res = await serial(() => be.handle(req));
      if (req.method === 'POST' && res.status < 400) {
        changed(req.from ?? 'page');
        void settle(be);
      }
      return res;
    })
    .catch((x: Error): DemoResponse => ({ status: 500, body: { error: { code: 'INTERNAL', message: x.message } } }))
    .then((res) => postMessage({ type: 'response', id, res }));
});

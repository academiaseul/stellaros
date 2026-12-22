/**
 * `node:module` for the browser build (esbuild alias). PGlite (0.6 and later) imports it only when
 * it runs under Node (`if (ENVIRONMENT_IS_NODE) { await import('node:module') }`), a branch the
 * demo's worker never takes. Its package.json maps `module` to nothing for browsers but not
 * `node:module`, so without this alias esbuild cannot build the worker.
 */
export function createRequire(): never {
  throw new Error('demo module shim: createRequire is not available in the browser');
}

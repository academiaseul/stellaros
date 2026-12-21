/**
 * Build the signing origin into dist/: one bundled script, pinned by a Subresource Integrity hash in
 * index.html. The output hash is printed (and kept in dist/build.json) so it can be published and compared.
 *
 *   npm run build -w @stellaros/signer                       development: API_ORIGIN defaults to http://127.0.0.1:8788
 *   SIGNER_PRODUCTION=1 API_ORIGIN=https://<the API> npm run build -w @stellaros/signer
 *                                                            production: also writes dist/vercel.json (security
 *                                                            headers) and checks the output; see build-lib.ts
 */
import { DEV_API_ORIGIN, buildSigner, parseProductionSwitch } from './build-lib.js';

const fail = (msg: string): never => {
  console.error(`SIGNER BUILD ERROR: ${msg}`);
  process.exit(1);
};

let production = false;
try {
  production = parseProductionSwitch(process.env.SIGNER_PRODUCTION);
} catch (e) {
  fail((e as Error).message);
}
const apiOrigin = process.env.API_ORIGIN?.trim() || (production ? fail('API_ORIGIN is required for a production build, e.g. API_ORIGIN=https://api.example.com') : DEV_API_ORIGIN);

try {
  const info = await buildSigner({ outDir: 'dist', apiOrigin, production });
  console.log(`signer built${production ? ' for production' : ''}: ${(info.bytes / 1024).toFixed(0)} KiB, ${info.sri}${production ? `, API ${apiOrigin}; dist/vercel.json written and checked` : ''}`);
} catch (e) {
  fail((e as Error).message);
}

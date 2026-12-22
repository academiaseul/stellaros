/** Bundle the console into dist/ (served by the API at the same origin). */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
mkdirSync(here('./dist'), { recursive: true });
await build({
  entryPoints: [here('./src/main.tsx')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  outfile: here('./dist/app.js'),
  logLevel: 'warning',
});
const js = readFileSync(here('./dist/app.js'));
const sri = `sha384-${createHash('sha384').update(js).digest('base64')}`;
writeFileSync(here('./dist/index.html'), readFileSync(here('./public/index.html'), 'utf8').replace('{{SRI}}', sri));
console.log(`console built: ${(js.length / 1024).toFixed(0)} KiB`);

/**
 * Build the public demo (ADR 021) into dist/, a static site with no server side:
 *   index.html + shell.js   the demo page (guide, people, device panel)
 *   worker.js               the in-browser backend: PGlite + FakeChainAccess + the real services
 *   console.html/.js        the real console, with frame-prelude.ts injected (no network)
 *   signer.html/.js         the real signing page, same treatment, in-app key only
 *   verify.html/.js         the audit log verifier: packages/audit's verifyChain over an export, no network
 *   pglite.*, initdb.wasm   PostgreSQL compiled to WebAssembly (pglite.data also as pglite.data.gz)
 * Every script is pinned by a Subresource Integrity hash. Public name stays neutral (Q1).
 *
 *   npm run build -w @stellaros/demo-web
 */
import { build, type Plugin } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { readMigrations } from '@stellaros/db';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const OUT = here('./dist');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

/** `import migrations from 'demo:migrations'` → the SQL files of @stellaros/db, inlined. */
const migrations: Plugin = {
  name: 'demo-migrations',
  setup(b) {
    b.onResolve({ filter: /^demo:migrations$/ }, () => ({ path: 'migrations', namespace: 'demo' }));
    b.onLoad({ filter: /.*/, namespace: 'demo' }, () => ({ contents: `export default ${JSON.stringify(readMigrations())};`, loader: 'js' }));
  },
};

// PostgreSQL in WebAssembly: the worker loads these next to itself (new URL(..., import.meta.url)).
const pglite = dirname(createRequire(import.meta.url).resolve('@electric-sql/pglite'));
for (const f of ['pglite.wasm', 'pglite.data', 'initdb.wasm']) copyFileSync(join(pglite, f), join(OUT, f));
/** pglite.data (PostgreSQL's files) also ships gzipped: Vercel does not compress
 * application/octet-stream. The worker inflates it and uses it only if it has exactly this many
 * bytes; otherwise PGlite fetches the plain pglite.data itself. */
const pgliteData = readFileSync(join(OUT, 'pglite.data'));
const pgliteGz = gzipSync(pgliteData, { level: 9 });
writeFileSync(join(OUT, 'pglite.data.gz'), pgliteGz);

const common = {
  bundle: true,
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
  alias: { 'node:crypto': here('./src/shims/crypto.ts'), 'node:module': here('./src/shims/module.ts') },
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
} as const;

await Promise.all([
  // The shell imports the signer's in-app key module: as in the demo signer, its development key database name.
  build({ ...common, entryPoints: [here('./src/shell.tsx')], format: 'iife', jsx: 'automatic', jsxImportSource: 'preact', inject: [here('../signer/src/buffer-shim.ts')], define: { ...common.define, __SIGNER_PRODUCTION__: 'false' }, outfile: join(OUT, 'shell.js') }),
  build({
    ...common,
    entryPoints: [here('./src/worker.ts')],
    format: 'esm',
    inject: [here('../signer/src/buffer-shim.ts')],
    plugins: [migrations],
    define: { ...common.define, __PGLITE_DATA_BYTES__: String(pgliteData.length) },
    outfile: join(OUT, 'worker.js'),
  }),
  build({
    ...common,
    entryPoints: [here('../console/src/main.tsx')],
    format: 'iife',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    inject: [here('./src/frame-prelude.ts')],
    define: { ...common.define, __FRAME__: '"console"' },
    outfile: join(OUT, 'console.js'),
  }),
  build({
    ...common,
    entryPoints: [here('../signer/src/main.ts')],
    format: 'iife',
    inject: [here('./src/frame-prelude.ts')],
    // The demo runs the signing page's development build (its demo paths), never the production one.
    define: { ...common.define, __FRAME__: '"device"', __SIGNER_PRODUCTION__: 'false' },
    outfile: join(OUT, 'signer.js'),
  }),
  // The audit verifier: only packages/audit and the crypto shim (SHA-256); no SDK, no Buffer global.
  build({ ...common, entryPoints: [here('./src/verify-page.ts')], format: 'iife', outfile: join(OUT, 'verify.js') }),
]);

const sri = (file: string) => `sha384-${createHash('sha384').update(readFileSync(join(OUT, file))).digest('base64')}`;
const script = (file: string) => `<script src="${file}" integrity="${sri(file)}" crossorigin="anonymous" defer></script>`;

/** The pages can only load their own pinned script, talk to nothing, and frame only each other.
 * connect-src is 'self' for the pages that fetch their own files, 'none' for the verifier. */
const csp = (extra = '', connect = "'self'") =>
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src ${connect}; base-uri 'none'; form-action 'none'${extra}">`;

// Site look: shared stylesheets and self-hosted fonts (OFL, from @fontsource).
for (const f of ['fonts.css', 'theme.css', 'frame-theme.css', 'favicon.svg']) copyFileSync(here(`./public/${f}`), join(OUT, f));
mkdirSync(join(OUT, 'fonts'), { recursive: true });
const require = createRequire(import.meta.url);
for (const m of readFileSync(here('./public/fonts.css'), 'utf8').matchAll(/fonts\/((sora|ibm-plex-sans|ibm-plex-mono)-latin-\d+-normal\.woff2)/g)) {
  copyFileSync(join(dirname(require.resolve(`@fontsource/${m[2]}/package.json`)), 'files', m[1]!), join(OUT, 'fonts', m[1]!));
}
/** Demo-only skin for the embedded product pages, inlined (no extra round trip per frame load)
 * after their own styles; it only redefines tokens. The CSP allows inline styles. */
const preloadFonts = ['sora-latin-600-normal', 'ibm-plex-sans-latin-400-normal', 'ibm-plex-mono-latin-400-normal']
  .map((f) => `<link rel="preload" href="fonts/${f}.woff2" as="font" type="font/woff2" crossorigin>`)
  .join('\n');
const skin = `${preloadFonts}\n<style>\n${readFileSync(here('./public/fonts.css'), 'utf8')}${readFileSync(here('./public/frame-theme.css'), 'utf8')}</style>\n</head>`;

// Demo page.
writeFileSync(
  join(OUT, 'index.html'),
  readFileSync(here('./public/index.html'), 'utf8')
    .replace('{{CSP}}', csp("; worker-src 'self'; frame-src 'self'"))
    .replace('{{SCRIPT}}', script('shell.js')),
);

// How it works (static, no script).
writeFileSync(join(OUT, 'architecture.html'), readFileSync(here('./public/architecture.html'), 'utf8').replace('{{CSP}}', csp()));

// The audit log verifier: reads a file the visitor picks, and may open no connection at all.
const verifyHtml = readFileSync(here('./public/verify.html'), 'utf8').replace('{{CSP}}', csp('', "'none'")).replace('{{SCRIPT}}', script('verify.js'));
if (!verifyHtml.includes("connect-src 'none'") || !verifyHtml.includes('verify.js')) throw new Error('verify page template changed: update build.ts');
writeFileSync(join(OUT, 'verify.html'), verifyHtml);

// The real console page, pointed at the demo bridge.
const consoleHtml = readFileSync(here('../console/public/index.html'), 'utf8')
  .replace('<meta name="signer-origin" content="{{SIGNER_ORIGIN}}">', `<meta name="signer-origin" content="demo">\n${csp()}`)
  .replace(/<script src="\/app\.js"[^>]*><\/script>/, script('console.js'))
  .replace('</head>', skin);
if (!consoleHtml.includes('console.js')) throw new Error('console page template changed: update build.ts');
writeFileSync(join(OUT, 'console.html'), consoleHtml);

// The real signing page: in-app key only, no explorer links (the demo addresses exist nowhere), and
// one demo sentence after the page's own sub-heading.
const SIGNER_SUB = 'It re-decodes the transaction on your device before you sign.</p>';
const DEMO_SUB = 'It re-decodes the transaction on your device before you sign. Demo: your identity comes from the signing link.</p>';
const signerHtml = readFileSync(here('../signer/public/index.html'), 'utf8')
  .replace('<meta name="api-origin" content="{{API_ORIGIN}}">', `<meta name="api-origin" content="">\n<meta name="wallets" content="in-app">\n${csp()}`)
  .replace('</style>', '  a[href^="https://stellar.expert"] { display: none; }\n</style>')
  .replace(SIGNER_SUB, DEMO_SUB)
  .replace(/<script src="\/app\.js"[^>]*><\/script>/, script('signer.js'))
  .replace('</head>', skin);
// Every replacement must have happened: a template change must not silently change the demo.
if (!signerHtml.includes('signer.js') || !signerHtml.includes('name="wallets"') || !signerHtml.includes(DEMO_SUB) || !signerHtml.includes('a[href^="https://stellar.expert"]') || /\{\{|Development build/.test(signerHtml))
  throw new Error('signer page template changed: update build.ts');
writeFileSync(join(OUT, 'signer.html'), signerHtml);

// Static-host headers (Vercel). CSP also travels as <meta>; frame-ancestors only works as a header.
writeFileSync(
  join(OUT, 'vercel.json'),
  JSON.stringify(
    {
      // Static files only: override any framework, install or build settings in the Vercel project.
      framework: null,
      installCommand: 'echo "static site: nothing to install"',
      buildCommand: 'echo "static site: nothing to build"',
      outputDirectory: '.',
      // Used by serve.ts for the demo alone. The public website puts the demo under /demo/ and
      // writes its own vercel.json from these headers (apps/site/assemble.ts).
      headers: [
        { source: '/fonts/(.*)', headers: [{ key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' }] },
        {
          source: '/(.*)',
          headers: [
            { key: 'Content-Security-Policy', value: "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" },
            { key: 'X-Content-Type-Options', value: 'nosniff' },
            { key: 'Referrer-Policy', value: 'no-referrer' },
            { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          ],
        },
      ],
    },
    null,
    2,
  ),
);

let total = 0;
for (const f of ['shell.js', 'worker.js', 'console.js', 'signer.js', 'verify.js', 'pglite.wasm', 'pglite.data', 'initdb.wasm']) total += readFileSync(join(OUT, f)).length;
const mib = (n: number) => (n / 1024 / 1024).toFixed(1);
console.log(`demo built in ${OUT}: ${mib(total)} MiB in total (pglite.data ${mib(pgliteData.length)} MiB is fetched as pglite.data.gz, ${mib(pgliteGz.length)} MiB)`);

/**
 * The signing page's build (pilot PR 3), shared by build.ts (the command), serve.ts (development
 * server), check-dist.ts (the publish workflow's re-check) and the tests.
 *
 * Production (SIGNER_PRODUCTION=1) differs from development in four ways:
 *  - API_ORIGIN is required: an https origin with a public DNS name, no path, no IP address, no
 *    localhost, no private-network name, no codename (it ships in the public page);
 *  - the bundle leaves out the development shortcuts (x-dev-person, the /demo/* routes, the testnet
 *    setup panel): main.ts reads __SIGNER_PRODUCTION__;
 *  - dist/vercel.json carries the security headers. Like the website's, it has no `git` setting, so
 *    the signer-site branch (which holds only this folder) deploys although the root vercel.json
 *    disables deploys of every source branch;
 *  - the output is checked before the build counts: no loopback address, no codename, no development
 *    wording or route, and every file and header as expected.
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DEV_API_ORIGIN = 'http://127.0.0.1:8788';

export type Header = { key: string; value: string };

/** SIGNER_PRODUCTION: unset, '' or '0' is a development build, '1' a production build; anything else is a mistake. */
export function parseProductionSwitch(raw: string | undefined): boolean {
  const v = raw?.trim() ?? '';
  if (v === '' || v === '0') return false;
  if (v === '1') return true;
  throw new Error('SIGNER_PRODUCTION must be unset, 0 or 1');
}

/** Host names that only resolve inside a private network (Railway's *.railway.internal among them). */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.lan', '.home.arpa'];

/** Why `origin` cannot be the production API address, or null when it can. */
export function apiOriginProblem(origin: string): string | null {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return 'is not a URL; expected e.g. https://api.example.com';
  }
  if (u.protocol !== 'https:') return 'must use https';
  // Browsers compare origins exactly (CSP connect-src, CORS): no path, trailing slash, default port or capitals.
  if (u.origin !== origin) return `must be a bare origin with no path, query, trailing slash, user name, default port or capitals${u.origin.startsWith('https://') ? ` (did you mean ${u.origin}?)` : ''}`;
  const host = u.hostname;
  // A trailing dot would slip past the name checks below (api.railway.internal. is still private).
  if (host.endsWith('.')) return 'must not end with a dot (write the name without the trailing dot)';
  // Any IP address is refused: this rules out loopback (127.0.0.0/8, ::1) and private ranges without
  // listing them. A production API has a DNS name with a certificate.
  if (/^\d+(\.\d+){3}$/.test(host) || host.startsWith('[')) return 'must be a DNS name, not an IP address';
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return 'is a local or private-network name that browsers cannot reach';
  if (!host.includes('.')) return 'must be a public DNS name (it has no dot)';
  if (/stellaros/i.test(origin)) return 'contains the internal codename, which would ship in the public page (decision Q1); give the service a neutral name';
  return null;
}

/** sha256 hashes of the page's own <style> blocks, as CSP sources. */
export function styleHashes(html: string): string[] {
  return [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`);
}

/**
 * The page may run only its own pinned script, apply only its own <style> block (by hash: no style
 * attributes, no injected stylesheets), talk only to the API, and never be framed.
 */
export function contentSecurityPolicy(apiOrigin: string, html: string): string {
  const styles = styleHashes(html);
  return [
    "default-src 'none'",
    "script-src 'self'",
    `style-src ${styles.length ? styles.join(' ') : "'none'"}`,
    `connect-src ${apiOrigin}`,
    "img-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Browser features the page never uses are switched off. clipboard-write stays on for the page's own
 * "Copy" buttons. Ledger over WebHID will need hid=(self) here (and usb=(self) for WebUSB).
 */
export const PERMISSIONS_POLICY = [
  'accelerometer=()',
  'autoplay=()',
  'bluetooth=()',
  'camera=()',
  'clipboard-read=()',
  'clipboard-write=(self)',
  'display-capture=()',
  'encrypted-media=()',
  'fullscreen=()',
  'geolocation=()',
  'gyroscope=()',
  'hid=()',
  'idle-detection=()',
  'magnetometer=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'picture-in-picture=()',
  'publickey-credentials-get=()',
  'screen-wake-lock=()',
  'serial=()',
  'usb=()',
  'xr-spatial-tracking=()',
].join(', ');

/** Every answer's headers. HSTS only on the real host (https); serve.ts sends the rest in development. */
export function securityHeaders(apiOrigin: string, html: string, opts: { hsts: boolean }): Header[] {
  return [
    { key: 'Content-Security-Policy', value: contentSecurityPolicy(apiOrigin, html) },
    { key: 'X-Frame-Options', value: 'DENY' },
    ...(opts.hsts ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }] : []),
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
    // Never cached: a new page (with a new SRI hash) must never meet an old app.js, or the reverse.
    { key: 'Cache-Control', value: 'no-store' },
  ];
}

/** dist/vercel.json for the signer-site branch: static files only, every path with the headers above. */
export function vercelConfig(apiOrigin: string, html: string) {
  return {
    // Static files only: override any framework, install or build settings in the Vercel project.
    framework: null,
    installCommand: 'echo "static site: nothing to install"',
    buildCommand: 'echo "static site: nothing to build"',
    outputDirectory: '.',
    headers: [{ source: '/(.*)', headers: securityHeaders(apiOrigin, html, { hsts: true }) }],
  };
}

/** Text that must never ship in the production page, with the reason. */
const FORBIDDEN: { re: RegExp; why: string; files?: RegExp }[] = [
  { re: /127\.0\.0\.1/, why: 'a loopback address' },
  { re: /localhost/i, why: 'a loopback name' },
  // Any case, in every file: the production in-app key database has a neutral name (inapp-key.ts).
  { re: /stellaros/i, why: 'the internal codename (decision Q1)' },
  { re: /Development build/i, why: 'development wording' },
  { re: /x-dev-person/, why: 'the development sign-in header' },
  { re: /\/demo\//, why: 'a development demo route' },
  { re: /\{\{[A-Z_]+\}\}/, why: 'an unfilled template placeholder' },
];
export const PRODUCTION_FILES = ['app.js', 'build.json', 'index.html', 'vercel.json'];

/** Everything wrong with a production build in `dir` for `apiOrigin`; empty when it may be published. */
export function productionDistProblems(dir: string, apiOrigin: string): string[] {
  const problems: string[] = [];
  if (!existsSync(dir)) return [`${dir} does not exist: build first`];
  const files = readdirSync(dir).sort();
  if (files.join() !== PRODUCTION_FILES.join()) return [`expected exactly ${PRODUCTION_FILES.join(', ')}; found ${files.join(', ') || 'nothing'}`];
  const text = Object.fromEntries(files.map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
  for (const f of files)
    for (const { re, why, files: only } of FORBIDDEN) {
      if (only && !only.test(f)) continue;
      const m = re.exec(text[f]!);
      if (m) problems.push(`${f}: "${m[0]}" is ${why} (…${text[f]!.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30).replace(/\s+/g, ' ')}…)`);
    }
  const html = text['index.html']!;
  const js = readFileSync(join(dir, 'app.js'));
  const sri = `sha384-${createHash('sha384').update(js).digest('base64')}`;
  if (!html.includes(`<script src="/app.js" integrity="${sri}" crossorigin="anonymous" defer></script>`)) problems.push('index.html: the script tag does not pin app.js by its SRI hash');
  if (!html.includes(`<meta name="api-origin" content="${apiOrigin}">`)) problems.push(`index.html: the API address is not ${apiOrigin}`);
  const info = JSON.parse(text['build.json']!) as { mode?: string; apiOrigin?: string; sri?: string };
  if (info.mode !== 'production' || info.apiOrigin !== apiOrigin || info.sri !== sri) problems.push('build.json: not a production build for this API address and app.js');
  const expected = JSON.stringify(vercelConfig(apiOrigin, html), null, 2);
  if (text['vercel.json'] !== expected) problems.push('vercel.json: not the expected static settings and security headers');
  return problems;
}

export interface BuildInfo {
  mode: 'development' | 'production';
  sri: string;
  sha256: string;
  bytes: number;
  apiOrigin: string;
}

/**
 * Build the signing page into `outDir`: one bundled script pinned by a Subresource Integrity hash in
 * index.html. A production build refuses a bad API address before touching `outDir`, and throws if
 * its output fails the checks above.
 */
export async function buildSigner(opts: { outDir: string; apiOrigin: string; production: boolean }): Promise<BuildInfo> {
  const { outDir, apiOrigin, production } = opts;
  if (production) {
    const problem = apiOriginProblem(apiOrigin);
    if (problem) throw new Error(`API_ORIGIN ${JSON.stringify(apiOrigin)} ${problem}`);
  }
  // Start empty, so nothing from an earlier build (such as a production vercel.json) is left behind.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  await build({
    entryPoints: [join(HERE, 'src/main.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    inject: [join(HERE, 'src/buffer-shim.ts')],
    define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"', __SIGNER_PRODUCTION__: String(production) },
    outfile: join(outDir, 'app.js'),
    logLevel: 'warning',
  });
  const js = readFileSync(join(outDir, 'app.js'));
  const sri = `sha384-${createHash('sha384').update(js).digest('base64')}`;
  const html = readFileSync(join(HERE, 'public/index.html'), 'utf8').replaceAll('{{SRI}}', sri).replaceAll('{{API_ORIGIN}}', apiOrigin);
  writeFileSync(join(outDir, 'index.html'), html);
  const info: BuildInfo = { mode: production ? 'production' : 'development', sri, sha256: createHash('sha256').update(js).digest('hex'), bytes: js.length, apiOrigin };
  writeFileSync(join(outDir, 'build.json'), JSON.stringify(info, null, 2));
  if (production) {
    writeFileSync(join(outDir, 'vercel.json'), JSON.stringify(vercelConfig(apiOrigin, html), null, 2));
    const problems = productionDistProblems(outDir, apiOrigin);
    if (problems.length) throw new Error(`the production build failed its checks:\n  ${problems.join('\n  ')}`);
  }
  return info;
}

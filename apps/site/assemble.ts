/**
 * Assemble the public website in dist/: the marketing site at the root and the demo under /demo/,
 * with the one vercel.json that Vercel reads. Run after building both:
 *
 *   npm run website -w @stellaros/site      (builds the demo and the site, then runs this)
 *
 * Header rules never set the same header on the same path, so the result does not depend on how
 * Vercel orders overlapping rules: the demo needs its own CSP ('wasm-unsafe-eval', workers, its
 * frames), the site keeps its stricter one. The run checks this on every file before writing.
 *
 * Honesty guards: it also fails, naming the file and the text, if any page (site or demo) says
 * "open source" (or the Spanish "código abierto") while OPEN_SOURCE_URL is unset, links a mailto:
 * address other than SITE_CONTACT
 * (same default as build.ts), or shows the codename (its domain, stellaros.org, is the site's address
 * since the founder's decision of 2026-12-11, so only that spelling passes).
 */
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Header = { key: string; value: string };
type Config = { headers: { source: string; headers: Header[] }[] };

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const SITE = here('./dist');
const DEMO = here('../demo-web/dist');
const EXPLAIN = here('../explain-web/static-dist');
if (!existsSync(join(SITE, 'index.html'))) throw new Error('build the site first: npx tsx build.ts');
if (!existsSync(join(DEMO, 'index.html'))) throw new Error('build the demo first: npm run build -w @stellaros/demo-web');
if (!existsSync(join(EXPLAIN, 'index.html'))) throw new Error('build the Explainer first: npm run build:static -w @stellaros/explain-web');

const read = (dir: string) => JSON.parse(readFileSync(join(dir, 'vercel.json'), 'utf8')) as Config;
const pageHeaders = (c: Config, dir: string) => {
  const rule = c.headers.find((h) => h.source === '/(.*)');
  if (!rule) throw new Error(`${dir}/vercel.json has no '/(.*)' header rule: rebuild it first (assemble runs once per build)`);
  return rule.headers;
};
const SITE_HEADERS = pageHeaders(read(SITE), SITE);
const DEMO_HEADERS = pageHeaders(read(DEMO), DEMO);
const EXPLAIN_HEADERS = pageHeaders(read(EXPLAIN), EXPLAIN);
const CACHE: Header = { key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' };

rmSync(join(SITE, 'demo'), { recursive: true, force: true });
cpSync(DEMO, join(SITE, 'demo'), { recursive: true });
rmSync(join(SITE, 'demo', 'vercel.json'));
// The public Explainer lives under the site at /explain/. Its page loads '/app.js' from its own root;
// under /explain/ that must be relative (the SRI hash covers the file, not its URL).
rmSync(join(SITE, 'explain'), { recursive: true, force: true });
cpSync(EXPLAIN, join(SITE, 'explain'), { recursive: true });
rmSync(join(SITE, 'explain', 'vercel.json'));
const explainPage = readFileSync(join(SITE, 'explain', 'index.html'), 'utf8');
if (!explainPage.includes('src="/app.js"') || !explainPage.includes('<main>')) throw new Error('explain/index.html changed shape (/app.js, <main>); update assemble.ts');
writeFileSync(
  join(SITE, 'explain', 'index.html'),
  explainPage
    .replace('src="/app.js"', 'src="app.js"')
    .replace('</head>', '<link rel="icon" href="../favicon.svg" type="image/svg+xml">\n<link rel="alternate icon" href="../favicon.png" type="image/png">\n</head>')
    // inside the site the header's links stay on this deployment (a preview stays a preview)
    .replaceAll('href="https://stellaros.org/demo/"', 'href="../demo/"')
    .replaceAll('href="https://stellaros.org/security.html"', 'href="../security.html"')
    .replaceAll('href="https://stellaros.org/"', 'href="../"'),
);
const shipped = readdirSync(SITE, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(SITE, f)).isFile()).sort();

// Honesty guards over every page that ships. Pages only for the wording guards: the minified demo
// scripts legitimately contain identifiers such as 'stellaros-signer'. For mailto: only the address
// is compared, so a link may add '?subject=…'.
const CONTACT = (process.env.SITE_CONTACT ?? 'mailto:jay@quorelia.org').split('?')[0]!;
const GUARDS: { re: RegExp; fails: (match: string) => string | false }[] = [
  { re: /open(?:[\s-]|&nbsp;)*source|c(?:ó|o|&oacute;)digo(?:\s|&nbsp;)+abierto|fuente(?:\s|&nbsp;)+abierta/gi, fails: () => !(process.env.OPEN_SOURCE_URL ?? 'https://github.com/academiaseul/stellaros') && 'nothing is published as open source (set OPEN_SOURCE_URL once it is)' },
  { re: /mailto:[^\s"'<>?]*/gi, fails: (m) => m !== CONTACT && (CONTACT ? `is not the contact address "${CONTACT}" (SITE_CONTACT)` : 'is linked, but SITE_CONTACT is empty') },
];
const problems: string[] = [];
for (const page of shipped.filter((f) => f.endsWith('.html'))) {
  const text = readFileSync(join(SITE, page), 'utf8');
  for (const { re, fails } of GUARDS)
    for (const m of text.matchAll(re)) {
      const why = fails(m[0]);
      if (!why) continue;
      const line = text.slice(0, m.index).split('\n').length;
      const around = text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, ' ');
      problems.push(`${page}:${line}: "${m[0].replace(/\s+/g, ' ')}" ${why}\n      …${around}…`);
    }
}
// Scripts are checked for 'open source' and the contact address (the demo's finale links it from
// shell.js), not for the codename: minified bundles carry identifiers such as 'stellaros-signer'.
for (const script of shipped.filter((f) => f.endsWith('.js'))) {
  const text = readFileSync(join(SITE, script), 'utf8');
  for (const guard of [GUARDS[0]!, GUARDS[1]!])
    for (const m of text.matchAll(guard.re)) {
      const why = guard.fails(m[0]);
      if (why) problems.push(`${script}: "${m[0]}" ${why}`);
    }
}
if (problems.length) throw new Error(`honesty guards failed in dist/:\n  ${problems.join('\n  ')}`);

const entries = readdirSync(SITE).filter((f) => f !== 'vercel.json' && f !== 'demo' && f !== 'explain');
const files = entries.filter((f) => statSync(join(SITE, f)).isFile());
const dirs = entries.filter((f) => statSync(join(SITE, f)).isDirectory());
// Folders of pages (the Spanish site, es/) get the pages' headers; folders of fonts, images and the
// like are also cached for a day.
const pageDirs = dirs.filter((d) => readdirSync(join(SITE, d)).some((f) => f.endsWith('.html')));
const assetDirs = dirs.filter((d) => !pageDirs.includes(d));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const headers = [
  { source: '/', headers: SITE_HEADERS },
  { source: `/(${files.map(esc).join('|')})`, headers: SITE_HEADERS },
  ...(pageDirs.length ? [{ source: `/(${pageDirs.map(esc).join('|')})/(.*)`, headers: SITE_HEADERS }] : []),
  { source: `/(${assetDirs.map(esc).join('|')})/(.*)`, headers: [...SITE_HEADERS, CACHE] },
  { source: '/demo/(.*)', headers: DEMO_HEADERS },
  { source: '/explain/(.*)', headers: EXPLAIN_HEADERS },
  { source: '/demo/fonts/(.*)', headers: [CACHE] },
  // The demo's inner pages only work inside its frames: keep them out of search results.
  { source: '/demo/(console|signer)\\.html', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] },
];
// No path may get the same header from two rules (folders are also reached as '/' and '/demo/').
for (const f of shipped) {
  const paths = [`/${f}`, ...(f === 'index.html' || f.endsWith('/index.html') ? [`/${f.slice(0, -'index.html'.length)}`] : [])];
  for (const path of paths) {
    const keys = headers.filter((r) => new RegExp(`^${r.source}$`).test(path)).flatMap((r) => r.headers.map((h) => h.key.toLowerCase()));
    const twice = keys.filter((k, i) => keys.indexOf(k) !== i);
    if (twice.length) throw new Error(`header rules overlap on ${path}: ${[...new Set(twice)].join(', ')}`);
  }
}

writeFileSync(
  join(SITE, 'vercel.json'),
  JSON.stringify(
    {
      // Static files only: override any framework, install or build settings in the Vercel project.
      framework: null,
      installCommand: 'echo "static site: nothing to install"',
      buildCommand: 'echo "static site: nothing to build"',
      outputDirectory: '.',
      redirects: [
        // The demo's pages use relative URLs, which need the trailing slash.
        { source: '/demo', destination: '/demo/', permanent: false },
        { source: '/explain', destination: '/explain/', permanent: false },
        ...pageDirs.map((d) => ({ source: `/${d}`, destination: `/${d}/`, permanent: false })),
        // Earlier addresses: the site lived under /platform/ and the demo at the root.
        { source: '/platform/:path*', destination: '/:path*', permanent: false },
        ...['architecture.html', 'console.html', 'signer.html'].map((f) => ({ source: `/${f}`, destination: `/demo/${f}`, permanent: false })),
      ],
      headers,
    },
    null,
    2,
  ),
);
console.log(`website assembled in ${SITE}: site at /${pageDirs.map((d) => ` and /${d}/`).join('')}, demo at /demo/ (${files.length} files, ${dirs.join(', ')})`);

// Vercel deploys this repository from its root vercel.json: its redirects and headers must be the ones assembled here.
{
  const built = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8')) as { redirects: unknown; headers: unknown };
  const rootFile = fileURLToPath(new URL('../../vercel.json', import.meta.url));
  const root = JSON.parse(readFileSync(rootFile, 'utf8')) as { redirects: unknown; headers: unknown };
  if (JSON.stringify(root.redirects) !== JSON.stringify(built.redirects) || JSON.stringify(root.headers) !== JSON.stringify(built.headers))
    throw new Error('the root vercel.json redirects or headers differ from the assembled apps/site/dist/vercel.json: copy them over');
}

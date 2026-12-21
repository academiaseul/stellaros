/**
 * Build the marketing site into dist/ (static; no server, no third-party requests): the English
 * pages from src/*.html, and the Spanish ones from src/es/*.html at /es/, checked against them.
 *
 *   npm run build -w @stellaros/site
 *
 * Settings (environment variables, all optional):
 *   SITE_BRAND    brand name shown everywhere (default "Treasury Console"; decision Q1: do not publish
 *                 under the codename until SDF consents in writing)
 *   SITE_URL      absolute https:// site URL with trailing slash, for the social-sharing image,
 *                 robots.txt and sitemap.xml (default: the live address, https://stellaros.org/,
 *                 decided 2026-12-11); the build fails on anything else
 *   SITE_ALSO_AT  other https:// addresses that serve the same files, comma-separated, listed as
 *                 extra Canonical lines in security.txt (RFC 9116) (default: the Vercel project's
 *                 own address, https://treasury-console-demo.vercel.app/; empty: none)
 *   SITE_ENDORSER company shown as "powered by …" next to the brand (default "Quorelia"; empty: none).
 *                 Site pages only: the demo footers (apps/demo-web) say it in their own text, and og.png
 *                 must be re-rendered with og.ts after a change
 *   SITE_MOTTO    motto in the footer (default "Decide together. Sign apart."; empty: none)
 *   SITE_MOTTO_ES the motto on the Spanish pages (default "Decidir juntos. Firmar por separado.";
 *                 empty: none)
 *   SITE_CONTACT  contact link (default "mailto:jay@quorelia.org"; empty: contact buttons point to
 *                 an on-page note saying the address is coming soon). assemble.ts fails if any page,
 *                 the demo's included, links another mailto: address
 */
import { build, transform } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, fingerprint, recorded, skeleton } from './src/translations.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const OUT = here('./dist');
const require = createRequire(import.meta.url);

const BRAND = process.env.SITE_BRAND ?? 'Treasury Console';
const SITE_URL = process.env.SITE_URL ?? 'https://stellaros.org/';
const ALSO_AT = (process.env.SITE_ALSO_AT ?? 'https://treasury-console-demo.vercel.app/').split(',').map((u) => u.trim()).filter(Boolean);
const CONTACT = process.env.SITE_CONTACT ?? 'mailto:jay@quorelia.org';
const ENDORSER = process.env.SITE_ENDORSER ?? 'Quorelia'; // "Treasury Console, powered by Quorelia" (founder, 2026-10-18)
const MOTTO = process.env.SITE_MOTTO ?? 'Decide together. Sign apart.';
const MOTTO_ES = process.env.SITE_MOTTO_ES ?? 'Decidir juntos. Firmar por separado.';
// The site is the main website; the demo lives inside it under demo/ (see assemble.ts).
const LINKS = {
  DEMO_URL: 'demo/',
  HOW_URL: 'demo/architecture.html',
  EXPLAINER_URL: 'explain/', // apps/explain-web, assembled under the site (assemble.ts)
  STELLAR_DOCS: 'https://developers.stellar.org/docs',
};
// og:image, robots.txt and the sitemap need the real public origin; check it before touching dist/.
for (const [name, url] of [['SITE_URL', SITE_URL], ...ALSO_AT.map((u) => ['SITE_ALSO_AT', u])])
  if (!url!.startsWith('https://') || !url!.endsWith('/')) throw new Error(`${name} must start with https:// and end with '/' (got "${url}")`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'img'), { recursive: true });
mkdirSync(join(OUT, 'fonts'), { recursive: true });

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** The mark: three keys of a quorum, two lit. A vault moves only when enough of its signers agree. */
/** The quorum mark: two lit stars joined (the signatures that agreed) and one open ring (a signer not
 * needed), 2 of 3. Lines stop short of each star: every signer is on its own device. */
const MARK = `<svg class="brand-mark" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><rect width="64" height="64" rx="15" fill="#1b2331"/><rect x="1.5" y="1.5" width="61" height="61" rx="13.5" fill="#0d1219"/><path d="M27.38 22.4 18.58 37.64" stroke="#4fb8f5" stroke-width="6"/><path d="M36.62 22.4 44.54 36.11M23.2 45.64h15.84" stroke="#44556c" stroke-width="6"/><circle cx="32" cy="14.4" r="7.04" fill="#8fd6ff"/><circle cx="13.96" cy="45.64" r="7.04" fill="#8fd6ff"/><circle cx="50.04" cy="45.64" r="5.8" fill="none" stroke="#7d889a" stroke-width="6"/></svg>`;

/** Inline a Lucide icon (lucide-static, ISC licence) as decorative SVG. */
const lucideDir = join(dirname(require.resolve('lucide-static/package.json')), 'icons');
const icon = (name: string, extra = '') =>
  readFileSync(join(lucideDir, `${name}.svg`), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+width="24"\s+height="24"/, '')
    .replace(/class="[^"]*"/, `class="icon ${extra}".trim() aria-hidden="true" focusable="false"`.replace('".trim()', '"'))
    .replace(/\n\s*/g, ' ')
    .trim();

/** Width and height of a baseline or progressive JPEG (SOF0/SOF2 marker). */
function jpegSize(file: string): { w: number; h: number } {
  const b = readFileSync(file);
  let i = 2;
  while (i < b.length) {
    const marker = b[i + 1]!;
    const len = b.readUInt16BE(i + 2);
    if (marker === 0xc0 || marker === 0xc2) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  throw new Error(`no JPEG size in ${file}`);
}

// Images: real product screens captured from the demo (see capture.ts).
for (const f of readdirSync(here('./public/img'))) copyFileSync(here(`./public/img/${f}`), join(OUT, 'img', f));
// Social-sharing images, one per language (og.png, og-es.png): rendered from the built hero by og.ts.
for (const f of ['og.png', 'og-es.png']) {
  try {
    copyFileSync(here(`./public/${f}`), join(OUT, f));
  } catch {
    console.warn(`no public/${f} yet (run og.ts)`);
  }
}
writeFileSync(join(OUT, 'favicon.svg'), MARK.replace('class="brand-mark" ', 'xmlns="http://www.w3.org/2000/svg" ').replace(' aria-hidden="true" focusable="false"', ''));

// Fonts (OFL, self-hosted so the CSP stays 'self'-only).
// Newsreader is the hero headline's serif; its italic sets the second sentence.
const faces: [string, string, number[], string[]?][] = [
  ['Sora', 'sora', [600]],
  ['IBM Plex Sans', 'ibm-plex-sans', [400, 500, 600]],
  ['IBM Plex Mono', 'ibm-plex-mono', [400, 500]],
  ['Newsreader', 'newsreader', [400], ['normal', 'italic']],
];
let fontCss = '';
for (const [family, slug, weights, styles = ['normal']] of faces) {
  const dir = join(dirname(require.resolve(`@fontsource/${slug}/package.json`)), 'files');
  for (const w of weights)
    for (const style of styles) {
      const file = `${slug}-latin-${w}-${style}.woff2`;
      copyFileSync(join(dir, file), join(OUT, 'fonts', file));
      fontCss += `@font-face{font-family:'${family}';font-style:${style};font-weight:${w};font-display:swap;src:url(fonts/${file}) format('woff2')}\n`;
    }
}

// Styles and script.
const css = (await transform(fontCss + readFileSync(here('./src/site.css'), 'utf8'), { loader: 'css', minify: true })).code;
writeFileSync(join(OUT, 'site.css'), css);
await build({ entryPoints: [here('./src/site.ts')], bundle: true, format: 'iife', platform: 'browser', target: ['es2020'], minify: true, legalComments: 'none', outfile: join(OUT, 'site.js'), logLevel: 'warning' });

const sri = (file: string) => `sha384-${createHash('sha384').update(readFileSync(join(OUT, file))).digest('base64')}`;
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";

// The Security page's own styles, linked only from that page.
writeFileSync(join(OUT, 'security.css'), (await transform(readFileSync(here('./src/security.css'), 'utf8'), { loader: 'css', minify: true })).code);

/** The site's languages. English pages are src/*.html; each other language has a folder of the same
 * pages (src/es/), served at /es/, and the build checks that they match (see TRANSLATIONS below). */
type Lang = 'en' | 'es';
/** Words the build itself puts into pages; everything else is in the templates. The brand lockup
 * ("powered by …") is the brand's name and stays the same in every language. */
const WORDS: Record<Lang, { productHeading: string; motto: string; contactNote: string }> = {
  en: {
    productHeading: BRAND === 'Treasury Console' ? 'Inside the Treasury Console.' : `The Treasury Console, running on ${escape(BRAND)}.`,
    motto: MOTTO,
    contactNote: 'Contact address coming soon. During the testnet preview, reach the team through the person who shared this page.',
  },
  es: {
    productHeading: BRAND === 'Treasury Console' ? 'Treasury Console por dentro.' : `Treasury Console, sobre ${escape(BRAND)}.`,
    motto: MOTTO_ES,
    contactNote: 'La dirección de contacto llegará pronto. Durante la vista previa en testnet, escríbele al equipo a través de quien te compartió esta página.',
  },
};

/** Fill one page template. Every page shares the same placeholders; `extra` adds page-only ones.
 * A page in a language folder (es/…) reaches the shared files one folder up: {{ROOT}} is '../'. */
const page = (src: string, lang: Lang = 'en', extra: Record<string, string> = {}) => {
  const root = '../'.repeat(src.split('/').length - 1);
  const base = `/${lang === 'en' ? src : src.slice(lang.length + 1)}`.replace(/\/index\.html$/, '/');
  const words = WORDS[lang];
  let html = readFileSync(here(`./src/${src}`), 'utf8')
    .replace('{{CSP}}', `<meta http-equiv="Content-Security-Policy" content="${POLICY}">`)
    .replace('{{STYLES}}', `<link rel="stylesheet" href="${root}site.css" integrity="${sri('site.css')}" crossorigin="anonymous">`)
    .replace('{{SCRIPT}}', `<script src="${root}site.js" integrity="${sri('site.js')}" crossorigin="anonymous" defer></script>`)
    // The same page in each language, for search engines; English is the default.
    .replace(
      '{{ALTERNATES}}',
      [['en', base], ['es', `/es${base}`], ['x-default', base]].map(([hl, path]) => `<link rel="alternate" hreflang="${hl}" href="${escape(SITE_URL + path!.slice(1))}">`).join('\n'),
    )
    .replaceAll('{{ROOT}}', root)
    .replaceAll('{{MARK}}', MARK)
    .replace('{{PRODUCT_HEADING}}', words.productHeading)
    .replaceAll('{{BRAND_LOCKUP}}', `<span class="brand-text"><span>${escape(BRAND)}</span>${ENDORSER ? `<small>powered by ${escape(ENDORSER)}</small>` : ''}</span>`)
    .replaceAll('{{BRAND_LABEL}}', escape(ENDORSER ? `${BRAND}, powered by ${ENDORSER}` : BRAND))
    .replace('{{BY_LINE}}', ENDORSER ? ` · powered by ${escape(ENDORSER)}` : '')
    .replace('{{MOTTO}}', words.motto ? `<p class="motto">${escape(words.motto)}</p>` : '')
    .replaceAll('{{BRAND}}', escape(BRAND))
    .replaceAll('{{SITE_URL}}', escape(SITE_URL))
    .replaceAll('{{SITE_HOST}}', escape(new URL(SITE_URL).host))
    .replaceAll('{{CONTACT_HREF}}', escape(CONTACT || '#get-in-touch'))
    .replaceAll('{{CONTACT_PLACEHOLDER}}', CONTACT ? 'false' : 'true')
    .replace('{{CONTACT_LINE}}', CONTACT.startsWith('mailto:') ? `<p class="foot-contact"><a href="${escape(CONTACT)}">${escape(CONTACT.slice(7))}</a></p>` : '')
    .replace('{{CONTACT_NOTE}}', CONTACT ? '' : `<p class="placeholder-note" id="get-in-touch">${words.contactNote}</p>`)
    .replace(/\{\{icon:([a-z0-9-]+)(?::([a-z0-9-]+))?\}\}/g, (_m, name: string, extra?: string) => icon(name, extra ?? ''));
  // Links to the demo and the Explainer are relative: from a language folder they start with '../'.
  for (const [k, v] of Object.entries(LINKS)) html = html.replaceAll(`{{${k}}}`, /^https?:/.test(v) ? v : root + v);
  for (const [k, v] of Object.entries(extra)) html = html.replaceAll(`{{${k}}}`, v);
  // Real intrinsic sizes for every screenshot, so nothing jumps while images load.
  html = html.replace(/<img src="((?:\.\.\/)*)img\/([^"]+\.jpg)" width="\d+" height="\d+"/g, (_m, up: string, f: string) => {
    const { w, h } = jpegSize(join(OUT, 'img', f));
    return `<img src="${up}img/${f}" width="${w}" height="${h}"`;
  });
  const left = html.match(/\{\{[A-Za-z_:-]+\}\}/g);
  if (left) throw new Error(`${src}: unfilled placeholders: ${left.join(', ')}`);
  mkdirSync(dirname(join(OUT, src)), { recursive: true });
  writeFileSync(join(OUT, src), html);
};
const securityStyles = (root: string) => ({ SECURITY_STYLES: `<link rel="stylesheet" href="${root}security.css" integrity="${sri('security.css')}" crossorigin="anonymous">` });
page('index.html');
page('security.html', 'en', securityStyles(''));
page('es/index.html', 'es');
page('es/security.html', 'es', securityStyles('../'));

/** Each translation must say what its English page says now, with the same structure. A Spanish
 * template records the fingerprint of the English template it was translated from (translations.ts);
 * after any change to the English page, update the Spanish one to match and record the new value. */
const TRANSLATIONS: [en: string, tr: string, enPath: string, trPath: string][] = [
  ['index.html', 'es/index.html', '/', '/es/'],
  ['security.html', 'es/security.html', '/security.html', '/es/security.html'],
];
for (const [en, tr, enPath, trPath] of TRANSLATIONS) {
  const now = fingerprint(readFileSync(here(`./src/${en}`), 'utf8'));
  const was = recorded(readFileSync(here(`./src/${tr}`), 'utf8'));
  if (was !== now)
    throw new Error(
      `src/${en} has changed since src/${tr} was translated from it (English fingerprint ${was ?? 'not recorded'}, now ${now}).\n` +
        `  Update src/${tr} to say what the English page says now, then record "English fingerprint ${now}" in its first comment.`,
    );
  const diff = compare(skeleton(readFileSync(join(OUT, en), 'utf8'), enPath, SITE_URL), skeleton(readFileSync(join(OUT, tr), 'utf8'), trPath, SITE_URL), [`dist/${en}`, `dist/${tr}`]);
  if (diff) throw new Error(diff);
}

// security.txt (RFC 9116), valid for 11 months from this build.
if (!CONTACT.startsWith('mailto:')) throw new Error('security.txt needs a mailto: SITE_CONTACT');
const expires = new Date();
expires.setUTCMonth(expires.getUTCMonth() + 11);
mkdirSync(join(OUT, '.well-known'), { recursive: true });
writeFileSync(
  join(OUT, '.well-known', 'security.txt'),
  readFileSync(here('./src/security.txt'), 'utf8')
    .replace('{{CONTACT}}', CONTACT)
    .replace('{{EXPIRES}}', expires.toISOString())
    .replace('Canonical: {{CANONICAL}}', [SITE_URL, ...ALSO_AT].map((u) => `Canonical: ${u}.well-known/security.txt`).join('\n'))
    .replace('{{POLICY}}', `${SITE_URL}security.html#disclosure`),
);

// Search engines: crawl everything. The demo's inner pages are not disallowed here: assemble.ts gives
// them a noindex header, which crawlers only see if they may fetch the page.
const today = new Date().toISOString().slice(0, 10);
writeFileSync(join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${SITE_URL}sitemap.xml\n`);
const urls = ['', 'security.html', 'es/', 'es/security.html', LINKS.DEMO_URL, LINKS.HOW_URL, 'demo/verify.html', LINKS.EXPLAINER_URL].map((p) => `  <url><loc>${escape(SITE_URL + p)}</loc><lastmod>${today}</lastmod></url>\n`);
writeFileSync(join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('')}</urlset>\n`);

// Static hosting (Vercel): no install or build, security headers, caching for fonts and images.
writeFileSync(
  join(OUT, 'vercel.json'),
  JSON.stringify(
    {
      framework: null,
      installCommand: 'echo "static site: nothing to install"',
      buildCommand: 'echo "static site: nothing to build"',
      outputDirectory: '.',
      headers: [
        {
          source: '/(.*)',
          headers: [
            { key: 'Content-Security-Policy', value: `${POLICY}; frame-ancestors 'none'` },
            { key: 'X-Content-Type-Options', value: 'nosniff' },
            { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
            { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          ],
        },
        { source: '/(fonts|img)/(.*)', headers: [{ key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' }] },
      ],
    },
    null,
    2,
  ),
);

let total = 0;
for (const f of ['index.html', 'es/index.html', 'site.css', 'site.js']) total += readFileSync(join(OUT, f)).length;
for (const f of readdirSync(join(OUT, 'img'))) total += readFileSync(join(OUT, 'img', f)).length;
for (const f of readdirSync(join(OUT, 'fonts'))) total += readFileSync(join(OUT, 'fonts', f)).length;
console.log(`site built (${BRAND}) in ${OUT}: ${(total / 1024).toFixed(0)} KiB`);

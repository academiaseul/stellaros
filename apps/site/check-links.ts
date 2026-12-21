/**
 * Link check for the assembled website in dist/ (run after `npm run website`).
 *
 *   npx tsx check-links.ts             every link inside the site: files, folders, #anchors
 *   npx tsx check-links.ts --external  also fetch every outside https:// link (nightly; needs network)
 *
 * Inside the site, a link must point at a shipped file (a folder means its index.html), and a
 * #fragment must match an id on the target page. Exits 1 and lists every broken link.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = fileURLToPath(new URL('./dist', import.meta.url));
if (!existsSync(join(DIST, 'index.html'))) throw new Error('build the website first: npm run website -w @stellaros/site');

const pages = readdirSync(DIST, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.html'));
const ids = new Map<string, Set<string>>();
const idsOf = (file: string) => {
  let set = ids.get(file);
  if (!set) {
    set = new Set([...readFileSync(file, 'utf8').matchAll(/\s(?:id|name)="([^"]+)"/g)].map((m) => m[1]!));
    ids.set(file, set);
  }
  return set;
};

const broken: string[] = [];
const external = new Map<string, string>(); // url → first page that links it
for (const page of pages) {
  const file = join(DIST, page);
  const html = readFileSync(file, 'utf8');
  for (const m of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    const link = m[1]!.replaceAll('&amp;', '&');
    if (/^(mailto:|data:|javascript:)/i.test(link)) continue;
    if (/^https?:\/\//i.test(link)) {
      if (!external.has(link)) external.set(link, page);
      continue;
    }
    const [path, fragment] = link.split('#', 2) as [string, string | undefined];
    let target = file;
    if (path) {
      const clean = path.split('?')[0]!;
      target = normalize(clean.startsWith('/') ? join(DIST, clean) : join(dirname(file), clean));
      if (!target.startsWith(DIST)) {
        broken.push(`${page}: "${link}" leaves the site`);
        continue;
      }
      if (clean.endsWith('/') || (existsSync(target) && statSync(target).isDirectory())) target = join(target, 'index.html');
      if (!existsSync(target)) {
        broken.push(`${page}: "${link}" → ${relative(DIST, target)} does not exist`);
        continue;
      }
    }
    if (fragment && target.endsWith('.html') && !idsOf(target).has(decodeURIComponent(fragment)))
      broken.push(`${page}: "${link}" → no id="${fragment}" in ${relative(DIST, target)}`);
  }
}

if (process.argv.includes('--external')) {
  for (const [url, page] of external) {
    try {
      const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'treasury-console-link-check' } });
      if (!res.ok) broken.push(`${page}: "${url}" answered ${res.status}`);
    } catch (e) {
      broken.push(`${page}: "${url}" failed (${(e as Error).message})`);
    }
  }
}

if (broken.length) {
  console.error(`${broken.length} broken link(s):\n  ${broken.join('\n  ')}`);
  process.exit(1);
}
console.log(`links ok: ${pages.length} pages${process.argv.includes('--external') ? `, ${external.size} outside links` : ` (${external.size} outside links not fetched)`}`);

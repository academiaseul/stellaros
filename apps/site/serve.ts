/**
 * Local static server for dist/ (the site alone, or the assembled website with the demo under
 * /demo/). It follows dist/vercel.json like Vercel does: redirects first, then every header rule
 * whose source matches, and index.html for a folder.
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT ?? 8850);
const DIST = fileURLToPath(new URL('./dist', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  // The demo's pglite.data.gz is sent as is, without Content-Encoding: its worker inflates it.
  '.gz': 'application/gzip',
};
type Header = { key: string; value: string };
const vercel = JSON.parse(readFileSync(join(DIST, 'vercel.json'), 'utf8')) as {
  redirects?: { source: string; destination: string }[];
  headers: { source: string; headers: Header[] }[];
};
// Vercel sources are path patterns: '/a/:path*' (zero or more segments) or regex groups.
const pattern = (source: string) => new RegExp(`^${source.replace(/\/:(\w+)\*/g, '(?:/(?<$1>.*))?')}$`);
const redirects = (vercel.redirects ?? []).map((r) => ({ re: pattern(r.source), to: r.destination }));
const rules = vercel.headers.map((h) => ({ re: pattern(h.source), headers: h.headers }));

createServer((req, res) => {
  const path = normalize(new URL(req.url ?? '/', 'http://x').pathname).replace(/^(\.\.[/\\])+/, '');
  for (const r of redirects) {
    const m = path.match(r.re);
    if (!m) continue;
    const to = r.to.replace(/\/:(\w+)\*/g, (_s, n: string) => (m.groups?.[n] ? `/${m.groups[n]}` : '/')).replace(/\/{2,}/g, '/');
    res.writeHead(307, { Location: to }).end();
    return;
  }
  let file = join(DIST, path);
  if (path.endsWith('/') || (existsSync(file) && statSync(file).isDirectory())) file = join(file, 'index.html');
  const type = TYPES[extname(file)];
  if (req.method !== 'GET' || !file.startsWith(DIST) || !type || !existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    return;
  }
  const headers: Record<string, string> = {};
  for (const r of rules) if (r.re.test(path)) for (const h of r.headers) headers[h.key] = h.value;
  res.writeHead(200, { 'Cache-Control': 'no-store', ...headers, 'Content-Type': type });
  res.end(readFileSync(file));
}).listen(PORT, '127.0.0.1', () => console.log(`site on http://127.0.0.1:${PORT}/`));

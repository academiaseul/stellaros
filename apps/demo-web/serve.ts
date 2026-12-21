/** Local static server for the built demo (dist/), with the same headers Vercel will send. */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT ?? 8790);
const DIST = fileURLToPath(new URL('./dist', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  // pglite.data.gz is sent as is, without Content-Encoding: the worker inflates it.
  '.gz': 'application/gzip',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const vercel = JSON.parse(readFileSync(join(DIST, 'vercel.json'), 'utf8')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
const headers = Object.fromEntries(vercel.headers.find((h) => (h as { source?: string }).source === '/(.*)')!.headers.map((h) => [h.key, h.value]));

createServer((req, res) => {
  const path = normalize(new URL(req.url ?? '/', 'http://x').pathname).replace(/^(\.\.[/\\])+/, '');
  const file = join(DIST, path.endsWith('/') ? `${path}index.html` : path);
  const type = TYPES[extname(file)];
  if (req.method !== 'GET' || !file.startsWith(DIST) || !type || !existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(readFileSync(file));
}).listen(PORT, '127.0.0.1', () => console.log(`demo on http://127.0.0.1:${PORT}/`));

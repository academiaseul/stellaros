/**
 * Static server for the signing origin (development). It sends the production security headers
 * (build-lib.ts) except HSTS, which only means something over https, so local runs and the
 * registration e2e test the page under the same CSP as the published one.
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { DEV_API_ORIGIN, securityHeaders } from './build-lib.js';

const PORT = Number(process.env.PORT ?? 8789);
const API_ORIGIN = process.env.API_ORIGIN ?? DEV_API_ORIGIN;
const files: Record<string, [string, string]> = {
  '/': ['dist/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['dist/app.js', 'text/javascript; charset=utf-8'],
};

createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  const f = files[path];
  if (!f || req.method !== 'GET') {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    return;
  }
  // The CSP allows the page's <style> block by its hash, so it is read from the current build.
  const headers = securityHeaders(API_ORIGIN, readFileSync('dist/index.html', 'utf8'), { hsts: false });
  res.writeHead(200, { 'Content-Type': f[1], ...Object.fromEntries(headers.map((h) => [h.key, h.value])) });
  res.end(readFileSync(f[0]));
}).listen(PORT, '127.0.0.1', () => console.log(`signing origin on http://127.0.0.1:${PORT} (talks only to ${API_ORIGIN})`));

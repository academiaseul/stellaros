/**
 * The signing page's production build (pilot PR 3): the API address it accepts, the security headers
 * it publishes (dist/vercel.json, and serve.ts in development), and what may never ship in it.
 * The real build runs here too, into a temporary folder.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PERMISSIONS_POLICY,
  apiOriginProblem,
  buildSigner,
  contentSecurityPolicy,
  parseProductionSwitch,
  productionDistProblems,
  securityHeaders,
  styleHashes,
  vercelConfig,
} from '../build-lib.js';

const API = 'https://api.example.test';
const tmp = mkdtempSync(join(tmpdir(), 'signer-build-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('SIGNER_PRODUCTION', () => {
  it('is off unless exactly 1, and anything else is a mistake', () => {
    for (const v of [undefined, '', '0', ' 0 ']) expect(parseProductionSwitch(v)).toBe(false);
    expect(parseProductionSwitch('1')).toBe(true);
    for (const v of ['yes', 'true', '2', 'on']) expect(() => parseProductionSwitch(v)).toThrow('SIGNER_PRODUCTION must be unset, 0 or 1');
  });
});

describe('the production API address', () => {
  it('accepts a bare https origin with a public DNS name', () => {
    for (const o of [API, 'https://treasury-api.up.railway.app', 'https://api.academiaseul.com', 'https://api.example.com:8443']) expect(apiOriginProblem(o)).toBeNull();
  });

  it('refuses http, loopback, private and IP addresses, paths and the codename', () => {
    const cases: [string, string][] = [
      ['http://127.0.0.1:8788', 'must use https'],
      ['http://api.example.com', 'must use https'],
      ['https://api.example.test/v1', 'did you mean https://api.example.test?'],
      ['https://api.example.test/', 'did you mean https://api.example.test?'],
      ['https://api.example.test?x=1', 'bare origin'],
      ['https://user@api.example.test', 'bare origin'],
      ['https://API.example.test', 'did you mean https://api.example.test?'],
      ['https://api.example.test:443', 'bare origin'],
      ['https://127.0.0.1', 'not an IP address'],
      ['https://127.1.2.3:8788', 'not an IP address'],
      ['https://10.0.0.5', 'not an IP address'],
      ['https://172.16.4.2', 'not an IP address'],
      ['https://192.168.1.10', 'not an IP address'],
      ['https://8.8.8.8', 'not an IP address'],
      ['https://[::1]', 'not an IP address'],
      ['https://[fd00::1]', 'not an IP address'],
      ['https://localhost', 'browsers cannot reach'],
      ['https://api.localhost', 'browsers cannot reach'],
      ['https://printer.local', 'browsers cannot reach'],
      ['https://api.railway.internal', 'browsers cannot reach'],
      ['https://router.home.arpa', 'browsers cannot reach'],
      ['https://intranet', 'it has no dot'],
      // A trailing dot is still the same private name (review finding: it slipped past the name checks).
      ['https://api.railway.internal.', 'must not end with a dot'],
      ['https://printer.local.', 'must not end with a dot'],
      ['https://intranet.', 'must not end with a dot'],
      ['https://api.example.com.', 'must not end with a dot'],
      ['https://stellaros-production.up.railway.app', 'codename'],
      ['https://api.stellaros.org', 'codename'],
      ['api.example.test', 'not a URL'],
      ['', 'not a URL'],
    ];
    for (const [origin, why] of cases) expect(apiOriginProblem(origin), origin).toContain(why);
  });
});

describe('security headers', () => {
  const html = '<head><style>\n  body { color: red; }\n</style></head><body><p class="sub">x</p></body>';
  const hash = `'sha256-${createHash('sha256').update('\n  body { color: red; }\n').digest('base64')}'`;

  it('allow only the page\'s own script and <style> block (by hash), the API, and no framing', () => {
    expect(styleHashes(html)).toEqual([hash]);
    expect(contentSecurityPolicy(API, html)).toBe(
      `default-src 'none'; script-src 'self'; style-src ${hash}; connect-src ${API}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    expect(contentSecurityPolicy(API, html)).not.toContain('unsafe');
    expect(contentSecurityPolicy(API, '<p>no styles</p>')).toContain("style-src 'none'");
  });

  it('are the full set on the host, and the same minus HSTS in development', () => {
    const prod = securityHeaders(API, html, { hsts: true });
    expect(Object.fromEntries(prod.map((h) => [h.key, h.value]))).toEqual({
      'Content-Security-Policy': contentSecurityPolicy(API, html),
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=31536000',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': PERMISSIONS_POLICY,
      'Cache-Control': 'no-store',
    });
    expect(securityHeaders(API, html, { hsts: false })).toEqual(prod.filter((h) => h.key !== 'Strict-Transport-Security'));
  });

  it('switch off device and sensor features, keeping only clipboard-write for the Copy buttons', () => {
    const features = Object.fromEntries(PERMISSIONS_POLICY.split(', ').map((f) => f.split('=') as [string, string]));
    expect(features['clipboard-write']).toBe('(self)');
    // Ledger over WebHID will need hid=(self) here; until then nothing else is allowed.
    for (const [f, allow] of Object.entries(features)) if (f !== 'clipboard-write') expect(allow, f).toBe('()');
    for (const f of ['camera', 'microphone', 'geolocation', 'hid', 'usb', 'serial', 'payment', 'clipboard-read']) expect(features[f], f).toBe('()');
  });

  it('the page code sets no style attribute, which this CSP would block (use a class in index.html)', () => {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    for (const f of readdirSync(src).filter((n) => n.endsWith('.ts'))) {
      const code = readFileSync(join(src, f), 'utf8');
      expect(code, f).not.toMatch(/\bstyle\s*:\s*['"`]|setAttribute\(\s*['"`]style|\.style\.cssText|innerHTML/);
    }
  });

  it('vercel.json: static files only, every path, and no `git` setting (so signer-site deploys)', () => {
    const c = vercelConfig(API, html);
    expect(c).not.toHaveProperty('git');
    expect(c).toMatchObject({ framework: null, outputDirectory: '.' });
    expect(c.headers).toEqual([{ source: '/(.*)', headers: securityHeaders(API, html, { hsts: true }) }]);
  });
});

describe('the production build', () => {
  const out = join(tmp, 'prod');
  let built: Awaited<ReturnType<typeof buildSigner>>;

  it('writes exactly the page, its script, build.json and vercel.json, and passes its own checks', async () => {
    built = await buildSigner({ outDir: out, apiOrigin: API, production: true });
    expect(readdirSync(out).sort()).toEqual(['app.js', 'build.json', 'index.html', 'vercel.json']);
    expect(productionDistProblems(out, API)).toEqual([]);
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    const js = readFileSync(join(out, 'app.js'));
    expect(built).toEqual({ mode: 'production', sri: `sha384-${createHash('sha384').update(js).digest('base64')}`, sha256: createHash('sha256').update(js).digest('hex'), bytes: js.length, apiOrigin: API });
    expect(JSON.parse(readFileSync(join(out, 'build.json'), 'utf8'))).toEqual(built);
    expect(html).toContain(`<meta name="api-origin" content="${API}">`);
    expect(html).toContain(`<script src="/app.js" integrity="${built.sri}" crossorigin="anonymous" defer></script>`);
    expect(html).toContain('<p class="sub">Separate signing page. It re-decodes the transaction on your device before you sign.</p>');
    expect(html).not.toContain('style=');
    // The CSP's style hash is the published page's own <style> block.
    const vercel = JSON.parse(readFileSync(join(out, 'vercel.json'), 'utf8')) as ReturnType<typeof vercelConfig>;
    expect(vercel).toEqual(JSON.parse(JSON.stringify(vercelConfig(API, html))));
    expect(vercel.headers[0]!.headers.find((h) => h.key === 'Content-Security-Policy')!.value).toContain(`style-src ${styleHashes(html)[0]};`);
  }, 60_000);

  it('ships no loopback address, codename, development wording or development shortcut', () => {
    const all = readdirSync(out).map((f) => readFileSync(join(out, f), 'utf8')).join('\n');
    for (const bad of ['127.0.0.1', 'localhost', 'StellarOS', 'Development build', 'x-dev-person', '/demo/', '/v1/signing-keys', 'Set up a testnet payment', '{{']) expect(all, bad).not.toContain(bad);
    const js = readFileSync(join(out, 'app.js'), 'utf8');
    expect(js).toContain('Open this page from the console.');
    expect(js).toContain('Treasury Console signing-key registration v2');
    // No codename in any case (D2): the in-app key database has a neutral name in production; the
    // development name stays out of the bundle.
    expect(all).not.toMatch(/stellaros/i);
    expect(js).toContain('"signing-keys"');
  });

  it('the dist check catches a planted problem, a missing or extra file, and another API address', () => {
    const clone = (name: string) => {
      const dir = join(tmp, name);
      mkdirSync(dir);
      for (const f of readdirSync(out)) writeFileSync(join(dir, f), readFileSync(join(out, f)));
      return dir;
    };
    const planted = clone('planted');
    writeFileSync(join(planted, 'app.js'), `${readFileSync(join(planted, 'app.js'), 'utf8')};fetch("http://localhost:8788/x")`);
    const problems = productionDistProblems(planted, API);
    expect(problems.some((p) => p.startsWith('app.js: "localhost" is a loopback name'))).toBe(true);
    expect(problems).toContain('index.html: the script tag does not pin app.js by its SRI hash');
    // The codename is refused in app.js too (it used to be exempt for the in-app key database name).
    const codename = clone('codename');
    writeFileSync(join(codename, 'app.js'), `${readFileSync(join(codename, 'app.js'), 'utf8')};indexedDB.open("stellaros-signer",1)`);
    expect(productionDistProblems(codename, API).some((p) => p.startsWith('app.js: "stellaros" is the internal codename'))).toBe(true);

    const extra = clone('extra');
    writeFileSync(join(extra, 'notes.txt'), 'x');
    expect(productionDistProblems(extra, API)).toEqual(['expected exactly app.js, build.json, index.html, vercel.json; found app.js, build.json, index.html, notes.txt, vercel.json']);

    const missing = clone('missing');
    rmSync(join(missing, 'vercel.json'));
    expect(productionDistProblems(missing, API)[0]).toContain('found app.js, build.json, index.html');

    expect(productionDistProblems(out, 'https://api.other.test')).toEqual([
      'index.html: the API address is not https://api.other.test',
      'build.json: not a production build for this API address and app.js',
      'vercel.json: not the expected static settings and security headers',
    ]);
    expect(productionDistProblems(join(tmp, 'nothing-here'), API)).toEqual([`${join(tmp, 'nothing-here')} does not exist: build first`]);
  });

  it('refuses a bad API address before touching the output folder', async () => {
    for (const bad of ['http://127.0.0.1:8788', 'https://api.example.test/v1']) {
      const dir = join(tmp, 'refused');
      await expect(buildSigner({ outDir: dir, apiOrigin: bad, production: true })).rejects.toThrow(`API_ORIGIN ${JSON.stringify(bad)}`);
      expect(existsSync(dir)).toBe(false);
    }
  });
});

describe('the development build', () => {
  it('keeps the development paths, writes no vercel.json, and has no development sentence either', async () => {
    const out = join(tmp, 'dev');
    const info = await buildSigner({ outDir: out, apiOrigin: 'http://127.0.0.1:8788', production: false });
    expect(info.mode).toBe('development');
    expect(readdirSync(out).sort()).toEqual(['app.js', 'build.json', 'index.html']);
    const js = readFileSync(join(out, 'app.js'), 'utf8');
    for (const devPath of ['x-dev-person', '/demo/info', '/v1/signing-keys']) expect(js, devPath).toContain(devPath);
    // Development keeps the old in-app key database name, so keys made there still load.
    expect(js).toContain('"stellaros-signer"');
    expect(js).not.toContain('"signing-keys"');
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    expect(html).toContain('<meta name="api-origin" content="http://127.0.0.1:8788">');
    expect(html).not.toContain('Development build');
  }, 60_000);
});

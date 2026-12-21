/**
 * Checks the static build in static-dist/ before it is published:
 *   npm run build && npm run check:static -w @stellaros/explain-web
 *
 * - the page loads exactly the script that was built, pinned by its hash (SRI);
 * - the Content Security Policy allows our own script only, no inline or eval'd code, no framing,
 *   and network access only to the four public RPC servers (two per network);
 * - no Stellar secret key appears anywhere in the output.
 * Exits non-zero with every problem listed.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { StrKey } from '@stellar/stellar-sdk';

const OUT = 'static-dist';
const problems: string[] = [];
const fail = (msg: string) => problems.push(msg);

for (const f of ['index.html', 'app.js', 'vercel.json']) if (!existsSync(`${OUT}/${f}`)) fail(`${OUT}/${f} is missing: run the build first`);
if (problems.length) finish();

// 1. The script tag pins the exact bytes of app.js.
const js = readFileSync(`${OUT}/app.js`);
const sri = `sha384-${createHash('sha384').update(js).digest('base64')}`;
const html = readFileSync(`${OUT}/index.html`, 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
if (scripts.length !== 1) fail(`index.html should load exactly one script, found ${scripts.length}`);
if (!scripts[0]?.includes(`src="/app.js"`) || !scripts[0]?.includes(`integrity="${sri}"`)) fail('index.html does not pin app.js by its current sha384 hash');
if (/<script\b[^>]*>[^<\s]/.test(html)) fail('index.html contains an inline script');

// 2. The Content Security Policy.
const cfg = JSON.parse(readFileSync(`${OUT}/vercel.json`, 'utf8')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
const headers = cfg.headers.find((h) => h.source === '/(.*)')?.headers ?? [];
const csp = headers.find((h) => h.key === 'Content-Security-Policy')?.value ?? '';
const directives = new Map(
  csp
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .filter((d) => d[0])
    .map(([name, ...values]) => [name!, values]),
);
const expect = (name: string, values: string[]) => {
  const got = directives.get(name);
  if (!got || got.length !== values.length || values.some((v) => !got.includes(v))) fail(`CSP ${name} is "${got?.join(' ') ?? '(missing)'}", expected "${values.join(' ')}"`);
};
expect('default-src', ["'none'"]);
expect('script-src', ["'self'"]);
expect('font-src', ["'self'"]);
// Written out here, not imported: a server added in the code must also be added on purpose in this check.
expect('connect-src', ['https://rpc.lightsail.network', 'https://soroban-rpc.mainnet.stellar.gateway.fm', 'https://soroban-testnet.stellar.org', 'https://soroban-rpc.testnet.stellar.gateway.fm']);
expect('frame-ancestors', ["'none'"]);
expect('base-uri', ["'none'"]);
expect('form-action', ["'none'"]);
if (/unsafe-eval|unsafe-hashes/.test(csp)) fail('CSP allows eval');
// Vercel serves the headers of the repository's root vercel.json (the whole website, Explainer at /explain/): its policy there must be the one built here.
const rootCsp = (JSON.parse(readFileSync('../../vercel.json', 'utf8')) as typeof cfg).headers.find((h) => h.source === '/explain/(.*)')?.headers.find((h) => h.key === 'Content-Security-Policy')?.value;
if (rootCsp !== csp) fail(`the root vercel.json's /explain/ Content-Security-Policy differs from the built one: "${rootCsp}"`);
for (const key of ['X-Content-Type-Options', 'Referrer-Policy']) if (!headers.some((h) => h.key === key)) fail(`header ${key} is missing`);

// 3. No secret keys in anything published.
for (const name of readdirSync(OUT).filter((n) => n !== 'fonts')) {
  const text = readFileSync(`${OUT}/${name}`, 'latin1');
  for (const m of text.matchAll(/\bS[A-Z2-7]{55}\b/g)) if (StrKey.isValidEd25519SecretSeed(m[0])) fail(`${OUT}/${name} contains a Stellar secret key`);
}

finish();

function finish(): never {
  if (problems.length) {
    console.error(`static build check failed:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log(`static build check passed (${sri})`);
  process.exit(0);
}

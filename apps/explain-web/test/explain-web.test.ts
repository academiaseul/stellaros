import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { handle } from '../src/server.js';
import { parseInput, InputError } from '../src/input.js';
import { RateLimiter } from '../src/rate-limit.js';
import { UNSAFE_TEXT } from '@stellaros/lookup';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const xdrTx = new TransactionBuilder(new Account(kp(1).publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: Asset.native(), amount: '3' }))
  .setTimeout(0)
  .build()
  .toXDR();

describe('parseInput', () => {
  it('accepts raw XDR with a network', () => {
    expect(parseInput(JSON.stringify({ input: ` ${xdrTx} `, network: 'testnet' }))).toEqual({ xdr: xdrTx, network: 'testnet', fromSep7: false });
  });

  it('reads XDR and network from a SEP-7 link and ignores the callback', () => {
    const link = `web+stellar:tx?xdr=${encodeURIComponent(xdrTx)}&network_passphrase=${encodeURIComponent(Networks.TESTNET)}&callback=url%3Ahttps%3A%2F%2Fevil.example`;
    expect(parseInput(JSON.stringify({ input: link }))).toEqual({ xdr: xdrTx, network: 'testnet', fromSep7: true });
  });

  it('defaults SEP-7 links without a passphrase to the public network', () => {
    expect(parseInput(JSON.stringify({ input: `web+stellar:tx?xdr=${encodeURIComponent(xdrTx)}` })).network).toBe('mainnet');
  });

  it.each([
    ['not json', 'BAD_JSON'],
    [JSON.stringify({}), 'MISSING_XDR'],
    [JSON.stringify({ input: 'AAAA', network: 'moonnet' }), 'BAD_NETWORK'],
    [JSON.stringify({ input: 'web+stellar:pay?destination=G' }), 'UNSUPPORTED_SEP7'],
  ])('rejects %s', (body, code) => {
    try {
      parseInput(body);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InputError);
      expect((e as InputError).code).toBe(code);
    }
  });
});

describe('RateLimiter', () => {
  it('allows a burst up to capacity, then refills over time', () => {
    let now = 0;
    const rl = new RateLimiter({ capacity: 3, refillPerMinute: 3, now: () => now });
    expect([rl.take('a'), rl.take('a'), rl.take('a'), rl.take('a')]).toEqual([true, true, true, false]);
    expect(rl.take('b')).toBe(true);
    now += 20_000; // one token back
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
  });
});

describe('HTTP server', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('serves the page with a strict CSP and no caching', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toContain('Transaction Explainer');
  });

  it('explains a transaction', async () => {
    const res = await fetch(`${base}/api/explain`, { method: 'POST', body: JSON.stringify({ input: xdrTx, network: 'testnet' }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { explanation: { operations: { summary: string }[] }; explanationHash: string };
    expect(body.explanation.operations[0]!.summary).toBe(`Pay 3 XLM from ${kp(1).publicKey()} to ${kp(2).publicKey()}.`);
    expect(body.explanationHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns 422 for invalid XDR without echoing it', async () => {
    const res = await fetch(`${base}/api/explain`, { method: 'POST', body: JSON.stringify({ input: 'SECRET-LOOKING-JUNK', network: 'testnet' }) });
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain('SECRET-LOOKING-JUNK');
  });

  it('rejects oversized bodies and wrong methods', async () => {
    const big = await fetch(`${base}/api/explain`, { method: 'POST', body: JSON.stringify({ input: 'A'.repeat(70_000) }) });
    expect(big.status).toBe(413);
    const get = await fetch(`${base}/api/explain`);
    expect(get.status).toBe(405);
  });
});

describe('the static page says when it goes online', () => {
  const file = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  it('the hint under the box names every case, the "recorded on testnet a few seconds ago" link among them', () => {
    const build = file('build-static.ts');
    const hint = /'(Decoded entirely in your browser\.[^']*)'/.exec(build)?.[1] ?? '';
    for (const online of ['paste a transaction hash', 'an account ID', 'follow the “recorded on testnet a few seconds ago” link', 'US dollar values', 'account checks']) expect(hint).toContain(online);
    // The build refuses a template without that link, or a page without the full hint.
    expect(build).toContain(`!html.includes('follow the “recorded on testnet a few seconds ago” link')`);
    expect(build).toContain(`!html.includes('id="recent">Explain a transaction recorded on testnet a few seconds ago</a>')`);
    // The template has the sentence the build replaces and the link the hint speaks of.
    const template = file('public/index.html');
    expect(template).toContain('Nothing is signed, submitted or stored. No wallet connection.');
    expect(template).toContain('id="recent">Explain a transaction recorded on testnet a few seconds ago</a>');
    // client.ts lists the same cases at its top.
    expect(file('src/client.ts')).toContain('the "recorded on testnet a few seconds ago" link asks one testnet server for a recent hash');
  });
});

describe('the page script served by the local server (public/app.js)', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  it('uses the same list of unsafe characters as the rest of the project', () => {
    expect(src).toContain(`const UNSAFE_TEXT = /${UNSAFE_TEXT}/gu;`);
  });
  it('writes no text to the page except through visible, rawJson or a fixed sentence', () => {
    expect(src).toContain('document.createTextNode(visible(c))');
    expect(src).not.toMatch(/innerHTML\s*\+?=|insertAdjacent|outerHTML/);
    const writes = [...src.matchAll(/\.textContent = ([^\n]*)/g)].map((m) => m[1]!);
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w, w).toMatch(/^(visible\(|rawJson\(|'|e\.completeness === 'partial'$)/);
  });
  it('shows hidden characters as codes and keeps the raw JSON readable back', () => {
    const start = src.indexOf('const UNSAFE_TEXT');
    const end = src.indexOf('function el(');
    const { visible, rawJson } = new Function(`${src.slice(start, end)}; return { visible, rawJson };`)() as { visible: (s: string) => string; rawJson: (v: unknown) => string };
    expect(visible('pay\u202ex\u200b')).toBe('pay\\u{202e}x\\u{200b}');
    const raw = rawJson({ memo: 'pay\u202ex\u200b\u{e0001}' });
    expect(raw).toBe('{\n  "memo": "pay\\u202ex\\u200b\\udb40\\udc01"\n}');
    expect(JSON.parse(raw)).toEqual({ memo: 'pay\u202ex\u200b\u{e0001}' });
  });
});


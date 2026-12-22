/**
 * The client on its own, against a scripted `fetch`: what it refuses before sending, what it sends,
 * when it sends again, and that the API key never shows up where it should not.
 * (The client against the real server code is tested in apps/api/test/sdk.test.ts.)
 */
import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StellarOS, StellarOSApiError, StellarOSConnectionError, StellarOSError, StellarOSWaitTimeoutError, StellarOSWebhookError, canonicalJson, newIdempotencyKey, verifyAuditChain, verifyWebhook, type AuditRecord } from '../src/index.js';

const KEY = `sos_test_0123abcd_${'k'.repeat(43)}`;
const ORG = '11111111-2222-4333-8444-555555555555';
const WALLET = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PROPOSAL = '99999999-8888-4777-8666-555555555555';
const DEST = `G${'A'.repeat(55)}`;

type Call = { url: string; init: RequestInit & { headers: Record<string, string> } };
function scripted(...answers: (Response | Error | (() => Response | Promise<Response>))[]) {
  const calls: Call[] = [];
  const f = (async (url: string, init: Call['init']) => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a() : a.clone();
  }) as unknown as typeof fetch;
  return { calls, fetch: f };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const apiError = (status: number, code: string, message = 'no') => json({ error: { code, message } }, status);
const client = (f: typeof fetch, extra: Record<string, unknown> = {}) => new StellarOS({ baseUrl: 'https://api.example.com', apiKey: KEY, orgId: ORG, fetch: f, ...extra });
const payment = { walletId: WALLET, destination: DEST, asset: { code: 'XLM' } as const, amount: '12.5', idempotencyKey: 'invoice-1042' };

afterEach(() => vi.useRealTimers());

describe('setting the client up', () => {
  it('needs an https address, something shaped like a key and an organisation id, and never repeats the key', () => {
    const ok = { baseUrl: 'https://api.example.com', apiKey: KEY, orgId: ORG };
    expect(() => new StellarOS(ok)).not.toThrow();
    expect(() => new StellarOS({ ...ok, baseUrl: 'http://127.0.0.1:8788' })).not.toThrow();
    expect(() => new StellarOS({ ...ok, baseUrl: 'http://localhost:8788/' })).not.toThrow();
    for (const baseUrl of ['http://api.example.com', 'ftp://api.example.com', 'api.example.com', '', 'https://user:pw@api.example.com', 'https://api.example.com/?x=1', 'https://api.example.com/#f', 'http://127.0.0.1.evil.com'])
      expect(() => new StellarOS({ ...ok, baseUrl }), baseUrl).toThrow(StellarOSError);
    for (const orgId of ['', 'acme', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', `${ORG}/../x`]) expect(() => new StellarOS({ ...ok, orgId }), orgId).toThrow(/orgId/);
    for (const [k, v] of [['timeoutMs', 0], ['timeoutMs', Number.NaN], ['timeoutMs', 1500.5], ['timeoutMs', 5e9], ['maxRetries', -1], ['maxRetries', 1.5], ['maxRetries', 99]] as const) expect(() => new StellarOS({ ...ok, [k]: v }), `${k}=${v}`).toThrow(StellarOSError);
    // Something that is not a key, such as a webhook secret or a real key with a stray space, is refused without being echoed.
    for (const apiKey of ['', 'whsec_abcdefghijklmnopqrstuvwxyz', `${KEY} `, `Bearer ${KEY}`, undefined as unknown as string]) {
      let message = '';
      try {
        new StellarOS({ ...ok, apiKey });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, String(apiKey)).toMatch(/apiKey/);
      if (apiKey) expect(message).not.toContain(apiKey.trim().slice(0, 12));
    }
  });

  it('printing, logging or serialising the client does not show the key', () => {
    const c = client(scripted(json([])).fetch);
    const secret = KEY.slice(18);
    for (const text of [JSON.stringify(c), inspect(c), inspect(c, { depth: 5, showHidden: true }), String(c), JSON.stringify(Object.entries(c)), JSON.stringify({ ...c })]) expect(text).not.toContain(secret);
    expect(JSON.stringify(c)).toContain('sos_test_0123abcd'); // the prefix, which names the key, is fine
    // Whatever word a key starts with, only its public part is shown.
    for (const word of ['a', 'ab', 'live', 'sandbox']) {
      const key = `sos_${word}_deadbeef_${'Zq'.repeat(20)}`;
      const shown = JSON.stringify(new StellarOS({ baseUrl: 'https://api.example.com', apiKey: key, orgId: ORG })) + inspect(new StellarOS({ baseUrl: 'https://api.example.com', apiKey: key, orgId: ORG }));
      expect(shown, word).toContain(`sos_${word}_deadbeef…`);
      expect(shown, word).not.toContain('Z');
    }
  });
});

describe('what is sent', () => {
  it('a proposal goes to the organisation in the options, with the key, the idempotency key and only the named fields', async () => {
    const s = scripted(json({ proposalId: PROPOSAL, state: 'SIGNING', explanation: {}, explanationHash: 'h', roundId: null }, 201));
    const input = { ...payment, memo: 'INV-42', orgId: 'other', actor: 'someone', apiKey: 'x', asset: { code: 'USDC', issuer: `G${'B'.repeat(55)}`, extra: 1 } };
    const out = await client(s.fetch).payments.propose(input);
    expect(out.proposalId).toBe(PROPOSAL);
    expect(s.calls).toHaveLength(1);
    const { url, init } = s.calls[0]!;
    expect(url).toBe(`https://api.example.com/v1/orgs/${ORG}/proposals`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual'); // a redirect is never followed
    expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'idempotency-key': 'invoice-1042', 'content-type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ walletId: WALLET, destination: DEST, asset: { code: 'USDC', issuer: `G${'B'.repeat(55)}` }, amount: '12.5', memo: 'INV-42' });
  });

  it('a base address with a path and a trailing slash is kept; reads go to the documented paths', async () => {
    const s = scripted(json([]), json([]), json({ proposalId: PROPOSAL, state: 'SIGNING', roundId: null, roundState: 'open' }), json({ records: [] }), json({ openapi: '3.1.0' }));
    const c = client(s.fetch, { baseUrl: 'https://example.com/treasury/' });
    await c.payments.list();
    await c.vaults.list();
    await c.payments.get(PROPOSAL);
    await c.audit.read();
    await c.openapi();
    expect(s.calls.map((x) => `${x.init.method} ${x.url}`)).toEqual([
      `GET https://example.com/treasury/v1/orgs/${ORG}/proposals`,
      `GET https://example.com/treasury/v1/orgs/${ORG}/wallets`,
      `GET https://example.com/treasury/v1/orgs/${ORG}/proposals/${PROPOSAL}`,
      `GET https://example.com/treasury/v1/orgs/${ORG}/audit`,
      'GET https://example.com/treasury/v1/openapi.json',
    ]);
    expect(s.calls[4]!.init.headers.authorization).toBeUndefined(); // the public description is read without the key
    expect(s.calls[0]!.init.body).toBeUndefined();
  });

  it('refuses a payment it can see is wrong, before anything is sent: above all an amount that is a number', async () => {
    const s = scripted(json({}));
    const c = client(s.fetch);
    const bad: [string, Record<string, unknown>, RegExp][] = [
      ['a number', { amount: 12.5 }, /never a number/],
      ['a bigint', { amount: 12n }, /never a number/],
      ['an exponent', { amount: '1e3' }, /plain decimal/],
      ['a sign', { amount: '-5' }, /plain decimal/],
      ['a comma', { amount: '1,5' }, /plain decimal/],
      ['spaces', { amount: ' 5 ' }, /plain decimal/],
      ['empty', { amount: '' }, /plain decimal/],
      ['a leading zero', { amount: '007' }, /plain decimal/],
      ['no idempotency key', { idempotencyKey: undefined }, /idempotencyKey/],
      ['a short idempotency key', { idempotencyKey: 'short' }, /idempotencyKey/],
      ['an idempotency key with a line break', { idempotencyKey: 'invoice-1042\r\nx-evil: 1' }, /idempotencyKey/],
      ['a wallet that is not an id', { walletId: '../admin' }, /walletId/],
      ['no destination', { destination: '' }, /destination/],
      ['no asset', { asset: undefined }, /asset/],
    ];
    for (const [what, change, message] of bad) await expect(c.payments.propose({ ...payment, ...change } as never), what).rejects.toThrow(message);
    await expect(c.payments.get('../../v1/orgs/other/proposals')).rejects.toThrow(/proposalId/);
    await expect(c.payments.get(`${PROPOSAL}?x=1`)).rejects.toThrow(/proposalId/);
    expect(s.calls).toHaveLength(0);
    expect(newIdempotencyKey()).toMatch(/^[0-9a-f-]{36}$/);
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey());
  });
});

describe('errors', () => {
  it('a server error becomes StellarOSApiError with the status and the code, and is not sent again', async () => {
    const s = scripted(apiError(409, 'VAULT_READ_ONLY', 'the vault takes no new payments'));
    const e = await client(s.fetch).payments.propose(payment).catch((x) => x);
    expect(e).toBeInstanceOf(StellarOSApiError);
    expect(e).toMatchObject({ status: 409, code: 'VAULT_READ_ONLY', message: 'the vault takes no new payments' });
    expect(s.calls).toHaveLength(1);
    for (const status of [400, 401, 403, 404, 409, 500]) {
      const one = scripted(apiError(status, 'SOME_CODE'));
      await expect(client(one.fetch).payments.list()).rejects.toMatchObject({ status, code: 'SOME_CODE' });
      expect(one.calls, String(status)).toHaveLength(1);
    }
  });

  it('an answer that is not the API’s JSON says so, whatever its status', async () => {
    for (const res of [new Response('<html>Bad gateway</html>', { status: 500 }), new Response('<html>Welcome</html>', { status: 200 }), new Response(null, { status: 204 }), json({ message: 'nope' }, 404), json(null), json('ok'), json(7), json(false)]) {
      const e = await client(scripted(res).fetch).vaults.list().catch((x) => x);
      expect(e).toBeInstanceOf(StellarOSApiError);
      expect(e).toMatchObject({ status: res.status, code: 'UNEXPECTED_RESPONSE' });
    }
  });

  it('no error message, and no property of an error, ever holds the key', async () => {
    const leaky = Object.assign(new TypeError(`fetch failed for Bearer ${KEY}`), { cause: Object.assign(new Error(`connect to ${KEY}`), { code: 'ECONNREFUSED' }) });
    const errors = [
      await client(scripted(leaky).fetch, { maxRetries: 0 }).payments.list().catch((x) => x),
      await client(scripted(apiError(401, 'UNAUTHENTICATED', 'invalid API key')).fetch).payments.list().catch((x) => x),
      await client(scripted(new Response(`echo ${KEY}`, { status: 500 })).fetch).payments.list().catch((x) => x),
      // Something in front of the API that echoes the request back in the API's own error shape.
      await client(scripted(apiError(400, `X ${KEY}`, `you sent Bearer ${KEY} twice: ${KEY}`)).fetch).payments.list().catch((x) => x),
      await client(scripted(apiError(400, 'LONG', 'x'.repeat(5000))).fetch).payments.list().catch((x) => x),
    ];
    expect(errors[3].message).toBe('you sent Bearer [api key] twice: [api key]');
    expect(errors[4].message).toHaveLength(500);
    expect(errors[0]).toBeInstanceOf(StellarOSConnectionError);
    expect(errors[0].message).toContain('ECONNREFUSED');
    for (const e of errors) {
      expect(e).toBeInstanceOf(StellarOSError);
      expect(`${e.message} ${e.stack} ${JSON.stringify(e)} ${inspect(e, { depth: 6 })}`).not.toContain(KEY.slice(18));
    }
  });
});

describe('a redirect', () => {
  it('is never followed and not sent again: the answer says the address redirects', async () => {
    for (const res of [new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } }), new Response(null, { status: 308, headers: { location: '/login' } })]) {
      const s = scripted(res);
      const e = await client(s.fetch).payments.list().catch((x) => x);
      expect(e).toBeInstanceOf(StellarOSApiError);
      expect(e).toMatchObject({ status: res.status, code: 'UNEXPECTED_RESPONSE', message: expect.stringMatching(/redirect/) });
      expect(s.calls).toHaveLength(1);
    }
  });
});

describe('sending again', () => {
  it('after no answer, a 429 or a 502/503/504: reads and proposals alike, the proposal with the same idempotency key', async () => {
    vi.useFakeTimers();
    const s = scripted(new TypeError('fetch failed'), apiError(503, 'UNAVAILABLE'), json({ proposalId: PROPOSAL, state: 'SIGNING', explanation: {}, explanationHash: 'h', roundId: null }, 201));
    const pending = client(s.fetch).payments.propose(payment);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).proposalId).toBe(PROPOSAL);
    expect(s.calls).toHaveLength(3);
    expect(new Set(s.calls.map((c) => c.init.headers['idempotency-key']))).toEqual(new Set(['invoice-1042']));
    expect(new Set(s.calls.map((c) => c.init.body))).toHaveProperty('size', 1);
  });

  it('each of 429, 502, 503 and 504 is sent again, for a read and for a proposal; a 500 never is', async () => {
    vi.useFakeTimers();
    for (const status of [429, 502, 503, 504]) {
      const read = scripted(apiError(status, 'X'), json([]));
      const r = client(read.fetch).payments.list();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await r, String(status)).toEqual([]);
      expect(read.calls, String(status)).toHaveLength(2);
      const write = scripted(apiError(status, 'X'), json({ proposalId: PROPOSAL, state: 'SIGNING' }, 201));
      const w = client(write.fetch).payments.propose(payment);
      await vi.advanceTimersByTimeAsync(2000);
      expect((await w).proposalId).toBe(PROPOSAL);
      expect(write.calls, String(status)).toHaveLength(2);
    }
    const no = scripted(apiError(500, 'INTERNAL'), json({ proposalId: PROPOSAL, state: 'SIGNING' }, 201));
    await expect(client(no.fetch).payments.propose(payment)).rejects.toMatchObject({ status: 500 });
    expect(no.calls).toHaveLength(1);
  });

  it('gives up after maxRetries and throws the last failure; waits as long as Retry-After asks, at most 30 s', async () => {
    vi.useFakeTimers();
    const s = scripted(apiError(429, 'RATE_LIMITED', 'slow down'));
    const failed = client(s.fetch).payments.list().catch((x) => x);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await failed).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    expect(Object.keys(await failed).sort()).toEqual(['code', 'name', 'status']); // nothing of the retry machinery is left on the error
    expect(s.calls).toHaveLength(3); // the first try and two more

    const none = scripted(apiError(503, 'X'));
    const once = client(none.fetch, { maxRetries: 0 }).payments.list().catch((x) => x);
    expect(await once).toMatchObject({ status: 503 });
    expect(none.calls).toHaveLength(1);

    const asked = scripted(json({ error: { code: 'RATE_LIMITED', message: 'x' } }, 429, { 'retry-after': '7' }), json([]));
    const waits = client(asked.fetch).payments.list();
    await vi.advanceTimersByTimeAsync(6900);
    expect(asked.calls).toHaveLength(1); // still waiting
    await vi.advanceTimersByTimeAsync(200);
    expect(await waits).toEqual([]);
    const long = scripted(json({ error: { code: 'RATE_LIMITED', message: 'x' } }, 429, { 'retry-after': '86400' }), json([]));
    const capped = client(long.fetch).payments.list();
    await vi.advanceTimersByTimeAsync(30_100);
    expect(await capped).toEqual([]);
    // Retry-After as a date, the form a proxy sends.
    vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
    const dated = scripted(json({ error: { code: 'UNAVAILABLE', message: 'x' } }, 503, { 'retry-after': 'Tue, 22 Dec 2026 12:00:09 GMT' }), json([]));
    const byDate = client(dated.fetch).payments.list();
    await vi.advanceTimersByTimeAsync(8900);
    expect(dated.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await byDate).toEqual([]);
  });

  it('a request that gets no answer in time fails as a timeout; stopping a request with a signal stops it at once and is not retried', async () => {
    const hang = ((_url: string, init: RequestInit) => new Promise((_, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason)))) as unknown as typeof fetch;
    const e = await client(hang, { timeoutMs: 40, maxRetries: 1 }).payments.list().catch((x) => x);
    expect(e).toBeInstanceOf(StellarOSConnectionError);
    expect(e).toMatchObject({ timeout: true });

    let calls = 0;
    const counting = ((url: string, init: RequestInit) => {
      calls++;
      return (hang as unknown as (u: string, i: RequestInit) => Promise<Response>)(url, init);
    }) as unknown as typeof fetch;
    const stop = new AbortController();
    const stopped = client(counting, { timeoutMs: 5000 }).payments.list({ signal: stop.signal }).catch((x) => x);
    stop.abort(new Error('caller gave up'));
    expect(await stopped).toMatchObject({ message: 'caller gave up' });
    expect(calls).toBe(1);

    // The headers arrived, the body never does: still a timeout (and sent again), not "unexpected answer".
    let stalled = 0;
    const stall = ((_url: string, init: RequestInit) => {
      stalled++;
      const body = new ReadableStream({ start: (c) => init.signal!.addEventListener('abort', () => c.error(init.signal!.reason)) });
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as unknown as typeof fetch;
    const slow = await client(stall, { timeoutMs: 40, maxRetries: 1 }).payments.list().catch((x) => x);
    expect(slow).toBeInstanceOf(StellarOSConnectionError);
    expect(slow).toMatchObject({ timeout: true });
    expect(stalled).toBe(2);
    const stop2 = new AbortController();
    const cut = client(stall, { timeoutMs: 5000 }).payments.list({ signal: stop2.signal }).catch((x) => x);
    await new Promise((r) => setTimeout(r, 10));
    stop2.abort(new Error('caller gave up'));
    expect(await cut).toMatchObject({ message: 'caller gave up' });
  });
});

describe('waiting for a payment', () => {
  const at = (state: string, roundState: string | null = 'open') => json({ proposalId: PROPOSAL, state, roundId: null, roundState });

  it('reads until the proposal is final, reports each change once, and returns it whatever the ending', async () => {
    vi.useFakeTimers();
    const s = scripted(at('SIGNING'), at('SIGNING'), at('SUBMITTED', 'submitted'), at('FAILED_ONCHAIN', 'failed'));
    const seen: string[] = [];
    const wait = client(s.fetch).payments.waitUntilFinal(PROPOSAL, { intervalMs: 1000, onChange: (p) => seen.push(p.state) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await wait).toMatchObject({ state: 'FAILED_ONCHAIN' }); // returned, not thrown: the caller checks the state
    expect(seen).toEqual(['SIGNING', 'SUBMITTED', 'FAILED_ONCHAIN']);
    expect(s.calls).toHaveLength(4);
  });

  it('returns on STALE too: that transaction can no longer run, and waiting changes nothing', async () => {
    vi.useFakeTimers();
    const s = scripted(at('SIGNING'), at('STALE', 'stale'));
    const wait = client(s.fetch).payments.waitUntilFinal(PROPOSAL);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await wait).toMatchObject({ state: 'STALE' });
    expect(s.calls).toHaveLength(2);
  });

  it('a read that fails for a passing reason does not end the wait; any other error does', async () => {
    vi.useFakeTimers();
    const s = scripted(at('SIGNING'), apiError(429, 'RATE_LIMITED'), new TypeError('fetch failed'), apiError(503, 'X'), at('CONFIRMED', 'confirmed'));
    const wait = client(s.fetch, { maxRetries: 0 }).payments.waitUntilFinal(PROPOSAL, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await wait).toMatchObject({ state: 'CONFIRMED' });
    expect(s.calls).toHaveLength(5);

    for (const [status, code] of [[404, 'NOT_FOUND'], [401, 'UNAUTHENTICATED'], [403, 'API_KEY_SCOPE']] as const) {
      const gone = scripted(at('SIGNING'), apiError(status, code));
      const ended = client(gone.fetch, { maxRetries: 0 }).payments.waitUntilFinal(PROPOSAL, { intervalMs: 1000 }).catch((x) => x);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await ended).toMatchObject({ status, code });
    }
    // Nothing but failures: the wait still ends on time, and says what it last knew.
    const down = scripted(apiError(503, 'X'));
    const never = client(down.fetch, { maxRetries: 0 }).payments.waitUntilFinal(PROPOSAL, { intervalMs: 1000, timeoutMs: 3500 }).catch((x) => x);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await never).toBeInstanceOf(StellarOSWaitTimeoutError);
    expect(await never).toMatchObject({ lastState: 'unknown' });
  });

  it('refuses options that are not numbers, and an answer that is not a proposal', async () => {
    const s = scripted(at('SIGNING'));
    const c = client(s.fetch);
    for (const o of [{ intervalMs: Number.NaN }, { timeoutMs: Number.NaN }, { timeoutMs: -1 }, { intervalMs: -5 }, { timeoutMs: Number.POSITIVE_INFINITY }]) await expect(c.payments.waitUntilFinal(PROPOSAL, o), JSON.stringify(o)).rejects.toThrow(/must be a number/);
    expect(s.calls).toHaveLength(0);
    for (const res of [json({}), json([]), json({ state: 7 })]) {
      const e = await client(scripted(res).fetch).payments.waitUntilFinal(PROPOSAL).catch((x) => x);
      expect(e).toBeInstanceOf(StellarOSApiError);
      expect(e).toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    }
  });

  it('gives up when the time is over and says the payment is not cancelled; a signal stops the wait', async () => {
    vi.useFakeTimers();
    const s = scripted(at('SIGNING'));
    const wait = client(s.fetch).payments.waitUntilFinal(PROPOSAL, { intervalMs: 1000, timeoutMs: 3500 }).catch((x) => x);
    await vi.advanceTimersByTimeAsync(10_000);
    const e = await wait;
    expect(e).toBeInstanceOf(StellarOSWaitTimeoutError);
    expect(e).toMatchObject({ proposalId: PROPOSAL, lastState: 'SIGNING' });
    expect(e.message).toMatch(/not been cancelled/);
    expect(s.calls.length).toBeLessThanOrEqual(4);

    const stop = new AbortController();
    const stopped = client(scripted(at('SIGNING')).fetch).payments.waitUntilFinal(PROPOSAL, { signal: stop.signal }).catch((x) => x);
    await vi.advanceTimersByTimeAsync(100);
    stop.abort(new Error('shutting down'));
    expect(await stopped).toMatchObject({ message: 'shutting down' });
  });
});

describe('checking a webhook', () => {
  const secret = `whsec_${'s'.repeat(43)}`;
  const now = new Date('2026-12-22T12:00:00Z');
  const t = Math.floor(now.getTime() / 1000);
  const body = JSON.stringify({ id: 'evt_1', type: 'transaction.confirmed', createdAt: now.toISOString(), orgId: ORG, audit: { seq: 7, hash: 'ab' }, actor: 'system:submitter', data: { proposalId: PROPOSAL, proposalState: 'CONFIRMED' } });
  const sign = (b: string | Uint8Array, time = t, key = secret) => `t=${time},v1=${createHmac('sha256', key).update(`${time}.`).update(b).digest('hex')}`;

  it('returns the event for the right secret and the exact bytes, as text or as bytes', () => {
    expect(verifyWebhook({ secret, signature: sign(body), body, now })).toMatchObject({ id: 'evt_1', type: 'transaction.confirmed', data: { proposalId: PROPOSAL } });
    expect(verifyWebhook({ secret, signature: sign(body), body: Buffer.from(body), now }).audit).toEqual({ seq: 7, hash: 'ab' });
    expect(verifyWebhook({ secret, signature: ` v1=${'0'.repeat(64)} , ${sign(body)}`, body, now }).id).toBe('evt_1'); // more than one v1: any may match
  });

  it('refuses everything else', () => {
    const refuse = (input: Record<string, unknown>, why: RegExp) => expect(() => verifyWebhook({ secret, signature: sign(body), body, now, ...input } as never), String(why)).toThrow(why);
    refuse({ secret: `whsec_${'x'.repeat(43)}` }, /does not match/);
    refuse({ body: body.replace('CONFIRMED', 'CONFIRMED ') }, /does not match/);
    refuse({ body: JSON.stringify(JSON.parse(body), null, 1) }, /does not match/); // parsed and written out again
    refuse({ now: new Date(now.getTime() + 301_000) }, /seconds old/);
    refuse({ now: new Date(now.getTime() - 301_000) }, /seconds old/);
    refuse({ signature: sign(body, t + 1).replace(`t=${t + 1}`, `t=${t}`) }, /does not match/); // the timestamp is part of what is signed
    for (const signature of [undefined, null, '', 'v1=abc', `t=${t}`, `t=${t},v1=zz`, `t=abc,v1=${'0'.repeat(64)}`, [sign(body), sign(body)], `t=${t},v1=${'0'.repeat(62)}`]) refuse({ signature }, /stellaros-signature|does not match/);
    for (const s of ['', 'secret', KEY, undefined]) refuse({ secret: s }, /whsec_/);
    refuse({ body: 'not json', signature: sign('not json') }, /not JSON/);
    refuse({ body: '{"hello":1}', signature: sign('{"hello":1}') }, /not a webhook event/);
    refuse({ body: 'null', signature: sign('null') }, /not a webhook event/);
    // A body that is not the raw bytes (a parsed object, nothing at all) is refused as a webhook error, never a TypeError.
    for (const b of [undefined, null, {}, JSON.parse(body), 5, [1]]) {
      let thrown: unknown;
      try {
        verifyWebhook({ secret, signature: sign(body), body: b as never, now });
      } catch (e) {
        thrown = e;
      }
      expect(thrown, JSON.stringify(b)).toBeInstanceOf(StellarOSWebhookError);
      expect((thrown as Error).message).toMatch(/raw request body/);
    }
    expect(() => verifyWebhook(undefined as never)).toThrow(StellarOSWebhookError);
    // A setting that is not a number never switches the age check off.
    const old = sign(body, t - 115 * 86_400);
    refuse({ signature: old }, /seconds old/);
    refuse({ signature: old, toleranceSeconds: Number.NaN }, /toleranceSeconds/);
    refuse({ signature: old, toleranceSeconds: -1 }, /toleranceSeconds/);
    refuse({ signature: old, now: new Date('nope') }, /toleranceSeconds/);
    expect(() => verifyWebhook({ secret, signature: sign(body, t - 3600), body, now, toleranceSeconds: 7200 })).not.toThrow();
    try {
      verifyWebhook({ secret, signature: 'bad', body, now });
    } catch (e) {
      expect(e).toBeInstanceOf(StellarOSWebhookError);
      expect((e as Error).message).not.toContain(secret);
    }
  });
});

describe('audit.verify on an answer that is not an audit log', () => {
  it('fails the check; no list of records is never an empty, valid log', async () => {
    for (const body of [{}, { records: null }, { records: 'x' }, []]) {
      const out = await client(scripted(json(body)).fetch).audit.verify();
      expect(out.check, JSON.stringify(body)).toMatchObject({ ok: false, brokenAt: 0 });
    }
    const head = { count: 0, head: '0'.repeat(64) };
    expect((await client(scripted(json({ records: [null], head })).fetch).audit.verify()).check).toMatchObject({ ok: false });
    expect((await client(scripted(json({ records: [], head })).fetch).audit.verify()).check).toMatchObject({ ok: true, count: 0 });
    // A server from before paging sends no `head`: the check fails and says why, it does not guess.
    expect((await client(scripted(json({ records: [], verification: { ok: true, count: 0, head: head.head } })).fetch).audit.verify()).check).toMatchObject({ ok: false, brokenAt: 0, reason: expect.stringMatching(/page the audit log/) });
  });
});

describe('checking an audit chain on this machine', () => {
  const chain = (n: number, orgId = ORG): AuditRecord[] => {
    const out: AuditRecord[] = [];
    let prev = '0'.repeat(64);
    for (let seq = 1; seq <= n; seq++) {
      const r = { orgId, seq, eventType: 'proposal.created', subjectRef: `proposal:${seq}`, actor: 'person:x', payload: { b: seq, a: { z: 1, y: [seq, null] } }, at: `2026-12-22T12:00:0${seq}.000Z` };
      const hash = require_hash(prev, r);
      out.push({ ...r, prevHash: prev, hash });
      prev = hash;
    }
    return out;
  };

  it('accepts an untouched chain in any order, and an empty one', () => {
    const c = chain(5);
    expect(verifyAuditChain(c)).toEqual({ ok: true, count: 5, head: c[4]!.hash });
    expect(verifyAuditChain([...c].reverse())).toEqual({ ok: true, count: 5, head: c[4]!.hash });
    expect(verifyAuditChain([])).toEqual({ ok: true, count: 0, head: '0'.repeat(64) });
  });

  it('finds a changed, missing, added or foreign record', () => {
    const c = chain(5);
    const change = (i: number, patch: Partial<AuditRecord>) => c.map((r, j) => (j === i ? { ...r, ...patch } : r));
    expect(verifyAuditChain(change(2, { payload: { b: 3, a: { z: 1, y: [3, null] }, extra: true } }))).toMatchObject({ ok: false, brokenAt: 3, reason: expect.stringMatching(/altered/) });
    expect(verifyAuditChain(change(2, { actor: 'person:y' }))).toMatchObject({ ok: false, brokenAt: 3 });
    expect(verifyAuditChain(change(2, { at: '2026-12-22T12:00:09.000Z' }))).toMatchObject({ ok: false, brokenAt: 3 });
    expect(verifyAuditChain(c.filter((r) => r.seq !== 3))).toMatchObject({ ok: false, brokenAt: 4, reason: expect.stringMatching(/missing/) });
    expect(verifyAuditChain(c.slice(1))).toMatchObject({ ok: false, brokenAt: 2 });
    expect(verifyAuditChain([...c, c[4]!])).toMatchObject({ ok: false });
    const other = chain(5, '22222222-2222-4333-8444-555555555555');
    expect(verifyAuditChain([...c.slice(0, 4), { ...other[4]!, prevHash: c[3]!.hash }])).toMatchObject({ ok: false, brokenAt: 5 });
    expect(verifyAuditChain(null as never)).toMatchObject({ ok: false });
    // Entries that are not records: an answer, not an exception.
    for (const bad of [[null], new Array(2), [...c, 'x'], [{ ...c[0]!, seq: '1' }], [{ seq: 1 }]]) expect(verifyAuditChain(bad as never)).toMatchObject({ ok: false, brokenAt: 0 });
  });

  it('with the head of an earlier check, finds a history that was rewritten or cut short, even when the new chain is consistent', () => {
    const before = chain(3);
    const head = { count: 3, head: before[2]!.hash };
    expect(verifyAuditChain(chain(5), { after: head })).toMatchObject({ ok: true, count: 5 }); // grew: fine
    expect(verifyAuditChain(chain(2), { after: head })).toMatchObject({ ok: false, reason: expect.stringMatching(/shorter/) });
    const rewritten = chain(5).map((r) => ({ ...r })); // a different, fully consistent history
    let prev = '0'.repeat(64);
    for (const r of rewritten) {
      r.actor = 'person:someone-else';
      r.prevHash = prev;
      r.hash = require_hash(prev, r);
      prev = r.hash;
    }
    expect(verifyAuditChain(rewritten)).toMatchObject({ ok: true });
    expect(verifyAuditChain(rewritten, { after: head })).toMatchObject({ ok: false, brokenAt: 3, reason: expect.stringMatching(/rewritten/) });
    expect(verifyAuditChain(chain(3), { after: { count: 0, head: '0'.repeat(64) } })).toMatchObject({ ok: true });
    // A reference that cannot be used fails the check; it never passes as "nothing to compare with".
    for (const after of [{}, { head: head.head }, { count: -3, head: head.head }, { count: Number.NaN, head: head.head }, { count: 0, head: head.head }, { count: 3 }, null, { count: 1.5, head: head.head }])
      for (const records of [rewritten, []]) expect(verifyAuditChain(records, { after: after as never }), JSON.stringify(after)).toMatchObject({ ok: false, brokenAt: 0, reason: expect.stringMatching(/earlier check/) });
  });

  it('canonical JSON sorts keys at every depth and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [{ z: 1, y: 2 }], b: null } })).toBe('{"a":{"b":null,"c":[{"y":2,"z":1}]},"b":1}');
  });
});

describe('paging', () => {
  const chainOf = (n: number): AuditRecord[] => {
    const out: AuditRecord[] = [];
    let prev = '0'.repeat(64);
    for (let seq = 1; seq <= n; seq++) {
      const r = { orgId: ORG, seq, eventType: 'proposal.created', subjectRef: `proposal:${seq}`, actor: 'person:x', payload: { n: seq }, at: '2026-12-22T12:00:00.000Z' };
      const hash = require_hash(prev, r);
      out.push({ ...r, prevHash: prev, hash });
      prev = hash;
    }
    return out;
  };
  /** A server holding `log`, answering the audit route's pages as the real one does. */
  const auditServer = (log: AuditRecord[], tamper: (page: AuditRecord[], after: number) => AuditRecord[] = (p) => p) => {
    const asked: { after: number; limit: number }[] = [];
    const f = (async (url: string) => {
      const q = new URL(url).searchParams;
      const after = Number(q.get('after'));
      const limit = Number(q.get('limit'));
      asked.push({ after, limit });
      return json({ records: tamper(log.filter((r) => r.seq > after).slice(0, limit), after), head: { count: log.length, head: log.at(-1)?.hash ?? '0'.repeat(64) } });
    }) as unknown as typeof fetch;
    return { asked, fetch: f };
  };

  it('a long audit log is read and checked 1000 records at a time', async () => {
    const log = chainOf(2500);
    const s = auditServer(log);
    const out = await client(s.fetch).audit.verify();
    expect(out.check).toEqual({ ok: true, count: 2500, head: log[2499]!.hash });
    expect(out.records).toHaveLength(2500);
    expect(s.asked).toEqual([{ after: 0, limit: 1000 }, { after: 1000, limit: 1000 }, { after: 2000, limit: 1000 }]);
    // Exactly on a page boundary: one more, empty, page settles it.
    const even = auditServer(chainOf(2000));
    expect((await client(even.fetch).audit.verify()).check).toMatchObject({ ok: true, count: 2000 });
    expect(even.asked.map((a) => a.after)).toEqual([0, 1000, 2000]);
    expect((await client(auditServer([]).fetch).audit.verify()).check).toEqual({ ok: true, count: 0, head: '0'.repeat(64) });
  });

  it('a later check starts at the record seen last, reads only what follows, and catches a break on any page', async () => {
    const log = chainOf(2500);
    const seen = { count: 1200, head: log[1199]!.hash };
    const s = auditServer(log);
    const out = await client(s.fetch).audit.verify({ after: seen });
    expect(out.check).toEqual({ ok: true, count: 2500, head: log[2499]!.hash });
    expect(out.records.map((r) => r.seq)).toEqual(log.slice(1200).map((r) => r.seq));
    expect(s.asked).toEqual([{ after: 1199, limit: 1000 }, { after: 2199, limit: 1000 }]);

    // A record altered on the second page; a page that skips ahead; a page that repeats.
    const altered = await client(auditServer(log, (p) => p.map((r) => (r.seq === 2300 ? { ...r, actor: 'person:y' } : r))).fetch).audit.verify({ after: seen });
    expect(altered.check).toMatchObject({ ok: false, brokenAt: 2300, reason: expect.stringMatching(/altered/) });
    const skipped = await client(auditServer(log, (p, after) => (after === 2199 ? p.slice(5) : p)).fetch).audit.verify({ after: seen });
    expect(skipped.check).toMatchObject({ ok: false, brokenAt: 2205, reason: expect.stringMatching(/missing/) });
    const repeated = await client(auditServer(log, (_p, after) => (after === 2199 ? log.slice(1199, 2199) : _p)).fetch).audit.verify({ after: seen });
    expect(repeated.check).toMatchObject({ ok: false });
    // A different, consistent history served to someone who saw the old one.
    const forked = chainOf(2500).map((r) => ({ ...r }));
    let prev = '0'.repeat(64);
    for (const r of forked) {
      r.actor = 'person:rewritten';
      r.prevHash = prev;
      r.hash = require_hash(prev, r);
      prev = r.hash;
    }
    expect((await client(auditServer(forked).fetch).audit.verify()).check.ok).toBe(true);
    expect((await client(auditServer(forked).fetch).audit.verify({ after: seen })).check).toMatchObject({ ok: false, brokenAt: 1200, reason: expect.stringMatching(/rewritten/) });
    expect((await client(auditServer(log.slice(0, 900)).fetch).audit.verify({ after: seen })).check).toMatchObject({ ok: false, reason: expect.stringMatching(/shorter/) });

    // What the short check does not read: a record before the one seen last, altered where it is stored.
    const early = log.map((r) => (r.seq === 5 ? { ...r, actor: 'person:y' } : r));
    expect((await client(auditServer(early).fetch).audit.verify({ after: seen })).check.ok).toBe(true);
    // `full: true` reads it all again, and still compares with what was seen.
    expect((await client(auditServer(early).fetch).audit.verify({ after: seen, full: true })).check).toMatchObject({ ok: false, brokenAt: 5 });
    const again = await client(auditServer(log).fetch).audit.verify({ after: seen, full: true });
    expect(again.check).toEqual({ ok: true, count: 2500, head: log[2499]!.hash });
    expect(again.records).toHaveLength(2500);
    expect((await client(auditServer(forked).fetch).audit.verify({ after: seen, full: true })).check).toMatchObject({ ok: false, brokenAt: 1200, reason: expect.stringMatching(/rewritten/) });
    expect((await client(auditServer(log.slice(0, 900)).fetch).audit.verify({ after: seen, full: true })).check).toMatchObject({ ok: false, reason: expect.stringMatching(/shorter/) });
  });

  it('a log, or a server, that never ends is stopped; more records than asked for are refused', async () => {
    let n = 0;
    const endless = (async (url: string) => {
      const q = new URL(url).searchParams;
      const after = Number(q.get('after'));
      n++;
      const all = chainOf(after + Number(q.get('limit')));
      return json({ records: all.slice(after), head: { count: 1e9, head: 'f'.repeat(64) } });
    }) as unknown as typeof fetch;
    const out = await client(endless).audit.verify({ maxRecords: 3000 });
    expect(out.check).toMatchObject({ ok: false, reason: expect.stringMatching(/maxRecords/) });
    expect(n).toBe(4); // three full pages, then one record more than allowed

    // maxRecords is a maximum: a complete log of exactly that many passes, one more fails, whatever the page size.
    for (const [size, max, ok] of [[3000, 3000, true], [3001, 3000, false], [999, 10, false], [10, 10, true], [2500, 1500, false], [1500, 1500, true]] as const) {
      const got = await client(auditServer(chainOf(size)).fetch).audit.verify({ maxRecords: max });
      expect(got.check.ok, `${size} records, maxRecords ${max}`).toBe(ok);
      expect(got.records.length).toBeLessThanOrEqual(max + 1);
    }
    // With a reference it counts the new records.
    const log = chainOf(2500);
    expect((await client(auditServer(log).fetch).audit.verify({ after: { count: 1200, head: log[1199]!.hash }, maxRecords: 1300 })).check.ok).toBe(true);
    expect((await client(auditServer(log).fetch).audit.verify({ after: { count: 1200, head: log[1199]!.hash }, maxRecords: 1299 })).check.ok).toBe(false);
    const tooMany = (async () => json({ records: chainOf(1001), head: { count: 1001, head: 'f'.repeat(64) } })) as unknown as typeof fetch;
    expect((await client(tooMany).audit.verify()).check).toMatchObject({ ok: false, reason: expect.stringMatching(/more records/) });
    // A short page is the end only if the same answer says the chain ends there.
    const cut = chainOf(2500);
    const short = (async () => json({ records: cut.slice(0, 500), head: { count: 2500, head: cut[2499]!.hash } })) as unknown as typeof fetch;
    expect((await client(short).audit.verify()).check).toMatchObject({ ok: false, brokenAt: 501, reason: expect.stringMatching(/2500 records but the records read end at 500/) });
    // A stored count no server could hold is a broken reference, not an exception.
    expect((await client(short).audit.verify({ after: { count: 2 ** 40, head: 'a'.repeat(64) } })).check).toMatchObject({ ok: false, brokenAt: 0, reason: expect.stringMatching(/earlier check/) });
    await expect(client(endless).audit.verify({ maxRecords: 0 })).rejects.toThrow(/maxRecords/);
  });

  it('verifyAuditChain can check a continuation on its own', () => {
    const log = chainOf(10);
    const from = { count: 4, head: log[3]!.hash };
    expect(verifyAuditChain(log.slice(4), { from })).toEqual({ ok: true, count: 10, head: log[9]!.hash });
    expect(verifyAuditChain([], { from })).toEqual({ ok: true, count: 4, head: from.head });
    expect(verifyAuditChain(log.slice(5), { from })).toMatchObject({ ok: false, brokenAt: 6 });
    expect(verifyAuditChain(log.slice(3), { from })).toMatchObject({ ok: false, brokenAt: 4 });
    expect(verifyAuditChain(log.slice(4), { from: { count: 4, head: log[2]!.hash } })).toMatchObject({ ok: false, brokenAt: 5, reason: expect.stringMatching(/prev_hash/) });
    for (const bad of [{}, { count: 4 }, { count: -1, head: from.head }, { count: 0, head: from.head }, { count: 4, head: 'xyz' }, null]) expect(verifyAuditChain(log.slice(4), { from: bad as never }), JSON.stringify(bad)).toMatchObject({ ok: false, brokenAt: 0 });
    expect(verifyAuditChain(log, { from, after: from })).toMatchObject({ ok: false, brokenAt: 0 });
  });

  it('the proposals iterator ends on a short page and refuses a list that does not move on', async () => {
    const row = (i: number) => ({ proposalId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, state: 'CONFIRMED' });
    const rows = Array.from({ length: 5 }, (_, i) => row(i));
    const asked: string[] = [];
    const paged = (async (url: string) => {
      const q = new URL(url).searchParams;
      asked.push(new URL(url).search);
      const start = q.get('before') ? rows.findIndex((r) => r.proposalId === q.get('before')) + 1 : 0;
      return json(rows.slice(start, start + Number(q.get('limit'))));
    }) as unknown as typeof fetch;
    const seen: string[] = [];
    for await (const p of client(paged).payments.all({ pageSize: 2 })) seen.push(p.proposalId);
    expect(seen).toEqual(rows.map((r) => r.proposalId));
    expect(asked).toEqual(['?limit=2', `?limit=2&before=${rows[1]!.proposalId}`, `?limit=2&before=${rows[3]!.proposalId}`]);

    const stuck = (async () => json([row(1), row(1)])) as unknown as typeof fetch;
    const read = async () => {
      let count = 0;
      for await (const _ of client(stuck).payments.all({ pageSize: 2 })) if (++count > 50) break;
      return count;
    };
    await expect(read()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    // Two pages that hand each other on for ever, and a page whose last entry has no id.
    const a = [row(1), row(2)];
    const b = [row(3), row(4)];
    let calls = 0;
    const cycle = (async (url: string) => (calls++, json(new URL(url).searchParams.get('before') === a[1]!.proposalId ? b : a))) as unknown as typeof fetch;
    await expect((async () => { for await (const _ of client(cycle).payments.all({ pageSize: 2 })) void _; })()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    expect(calls).toBe(3);
    const noId = (async () => json([row(1), { state: 'CONFIRMED' }])) as unknown as typeof fetch;
    await expect((async () => { for await (const _ of client(noId).payments.all({ pageSize: 2 })) void _; })()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE', message: expect.stringMatching(/no id/) });
    const fat = (async () => json(rows)) as unknown as typeof fetch;
    await expect((async () => { for await (const _ of client(fat).payments.all({ pageSize: 2 })) void _; })()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    await expect(client((async () => json({ nope: 1 })) as unknown as typeof fetch).payments.list()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });
});

/** The documented rule, written out here on its own: SHA-256(prev ‖ canonical JSON of the seven fields). */
function require_hash(prev: string, r: Omit<AuditRecord, 'hash' | 'prevHash'>): string {
  const sorted = (v: unknown): unknown => (v === null || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(sorted) : Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])));
  const body = JSON.stringify(sorted({ orgId: r.orgId, seq: r.seq, eventType: r.eventType, subjectRef: r.subjectRef, actor: r.actor, payload: r.payload, at: r.at }));
  return createHashHex(prev + body);
}
import { createHash } from 'node:crypto';
function createHashHex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

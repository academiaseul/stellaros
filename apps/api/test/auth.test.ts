import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { AuthService, ConsoleMailer, ResendMailer, type Mailer } from '../src/auth.js';
import { KernelService } from '../src/service.js';

const CONSOLE = 'https://console.test';
let db: Db;
let app: FastifyInstance;
let mailer: ConsoleMailer;
let now: Date;
let auth: AuthService;
let svc: KernelService;
let ana: string;

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  now = new Date('2026-10-15T12:00:00Z');
  mailer = new ConsoleMailer();
  svc = new KernelService({ db, chain: new FakeChainAccess('testnet'), now: () => now });
  auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now: () => now });
  app = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: true });
  const org = await svc.bootstrapOrg({ name: 'Acme', members: [{ displayName: 'Ana', role: 'approver', email: 'Ana@Example.com' }] });
  ana = org.members[0]!.personId;
});
afterEach(() => vi.restoreAllMocks());

const tokenFromMail = () => mailer.sent.at(-1)!.link.split('#token=')[1]!;
/** Ask for a link; the email goes out in the background, so wait for it. */
async function requestLink(email: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email } });
  await auth.settled();
  return r;
}
async function login(email = 'ana@example.com'): Promise<string> {
  await requestLink(email);
  const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token: tokenFromMail() } });
  return (r.headers['set-cookie'] as string).split(';')[0]!;
}

describe('magic-link login', () => {
  it('emails a single-use link in the URL fragment and sets a locked-down session cookie', async () => {
    const r = await requestLink(' ANA@example.com ');
    expect(r.statusCode).toBe(202);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.link).toMatch(/^https:\/\/console\.test\/login#token=[A-Za-z0-9_-]{43}$/);

    const v = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token: tokenFromMail() } });
    expect(v.statusCode).toBe(200);
    const cookie = v.headers['set-cookie'] as string;
    expect(cookie).toMatch(/^sos_session=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200; Secure$/);

    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie: cookie.split(';')[0]! } });
    expect(me.json()).toMatchObject({ personId: ana, email: 'ana@example.com', orgs: [{ name: 'Acme', role: 'approver' }] });
  });

  it('does not reveal whether an email is registered', async () => {
    const r = await requestLink('nobody@example.com');
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual((await requestLink('ana@example.com')).json());
    expect(mailer.sent.map((m) => m.to)).toEqual(['ana@example.com']);
  });

  it('links work once and expire after 15 minutes', async () => {
    await requestLink('ana@example.com');
    const token = tokenFromMail();
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } })).statusCode).toBe(401);

    await requestLink('ana@example.com');
    const late = tokenFromMail();
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token: late } })).json().error.code).toBe('INVALID_LINK');
  });

  it('limits links to 5 per hour per person', async () => {
    for (let i = 0; i < 7; i++) await requestLink('ana@example.com');
    expect(mailer.sent).toHaveLength(5);
  });

  it('keeps the limit when requests arrive in parallel', async () => {
    const answers = await Promise.all(Array.from({ length: 9 }, () => app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email: 'ana@example.com' } })));
    await auth.settled();
    expect(answers.every((a) => a.statusCode === 202)).toBe(true);
    // A request for an address whose request is still running is ignored, so simultaneous ones
    // collapse; never more than the limit either way.
    expect(mailer.sent.length).toBeGreaterThanOrEqual(1);
    expect(mailer.sent.length).toBeLessThanOrEqual(5);
  });

  it('a flood of requests for one member neither crowds out another member nor queues up database work', async () => {
    const log: string[] = [];
    auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now: () => now, log: (line) => log.push(line) });
    await svc.bootstrapOrg({ name: 'Beta', members: [{ displayName: 'Ben', role: 'approver', email: 'ben@example.com' }] });
    const query = vi.spyOn(db, 'query');
    for (let i = 0; i < 300; i++) void auth.requestLink('ana@example.com');
    void auth.requestLink('ben@example.com');
    await auth.settled();
    // One lookup for Ana's whole flood (and one for Ben), not one per request.
    expect(query.mock.calls.filter(([sql]) => /FROM persons WHERE lower\(email\)/.test(sql)).length).toBe(2);
    expect(log.filter((l) => l.includes('dropped'))).toEqual([]);
    expect(mailer.sent.filter((m) => m.to === 'ben@example.com')).toHaveLength(1);
    expect(mailer.sent.filter((m) => m.to === 'ana@example.com').length).toBeLessThanOrEqual(5);
  });

  it('beyond 100 requests in progress, new ones are dropped, with a rate-limited log line', async () => {
    const log: string[] = [];
    auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now: () => now, log: (line) => log.push(line) });
    for (let i = 0; i < 130; i++) void auth.requestLink(`stranger${i}@example.com`);
    await auth.settled();
    expect(log).toEqual(['sign-in link requests dropped: 1 (too many still in progress)']);
    now = new Date(now.getTime() + 61_000);
    for (let i = 0; i < 101; i++) void auth.requestLink(`other${i}@example.com`);
    await auth.settled();
    expect(log.at(-1)).toBe('sign-in link requests dropped: 30 (too many still in progress)');
  });

  it('rejects verification and cookie-authenticated writes from another site (CSRF)', async () => {
    await requestLink('ana@example.com');
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: 'https://evil.example' }, payload: { token: tokenFromMail() } })).statusCode).toBe(403);
    const cookie = await login();
    const forged = await app.inject({ method: 'POST', url: '/v1/rounds/00000000-0000-0000-0000-000000000000/reject', headers: { cookie, origin: 'https://evil.example' }, payload: {} });
    expect(forged.json().error.code).toBe('BAD_ORIGIN');
  });

  it('logout revokes the session', async () => {
    const cookie = await login();
    await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie, origin: CONSOLE } });
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('sessions expire after 12 hours', async () => {
    const cookie = await login();
    now = new Date(now.getTime() + 13 * 3600_000);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('the development header is ignored when dev auth is off', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { 'x-dev-person': ana } })).statusCode).toBe(401);
  });
});

describe('sign-in requests never fail or slow down on the mail provider', () => {
  const withMailer = (m: Mailer, log: string[]) => {
    auth = new AuthService(db, m, { consoleOrigin: CONSOLE, now: () => now, log: (line) => log.push(line) });
    app = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: true });
  };

  it('a provider error still answers 202, the same as for an unknown address, and logs no link', async () => {
    const log: string[] = [];
    let link = '';
    withMailer({ emails: true, sendLoginLink: async (_to, l) => { link = l; throw new Error(`provider rejected ${l}`); }, sendNotice: async () => undefined }, log);
    const member = await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email: 'ana@example.com' } });
    const stranger = await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email: 'nobody@example.com' } });
    await auth.settled();
    expect(member.statusCode).toBe(202);
    expect(member.json()).toEqual(stranger.json());
    expect(link).toContain('#token=');
    const token = link.split('#token=')[1]!;
    expect(log).toHaveLength(1);
    expect(log[0]).toContain(ana);
    expect(log[0]).not.toContain(token);
    expect(log[0]).not.toContain('ana@example.com');
  });

  it('answers before a slow provider finishes', async () => {
    const log: string[] = [];
    let release!: () => void;
    let started = false;
    withMailer({ emails: true, sendLoginLink: () => { started = true; return new Promise<void>((r) => (release = r)); }, sendNotice: async () => undefined }, log);
    const r = await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email: 'ana@example.com' } });
    expect(r.statusCode).toBe(202);
    await vi.waitFor(() => expect(started).toBe(true));
    let settled = false;
    const done = auth.settled().then(() => (settled = true));
    await new Promise((res) => setTimeout(res, 20));
    expect(settled).toBe(false); // the email is still "sending"; the caller already has its answer
    release();
    await done;
    expect(log).toEqual([]);
  });

  it('the Resend mailer gives up after its timeout (10 s by default)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    // A provider that never answers: only the abort signal ends the request.
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason))));
    try {
      await expect(new ResendMailer('key', 'from@example.com', 20).sendLoginLink('ana@example.com', 'https://x/login#token=t')).rejects.toThrow(/timeout|abort/i);
      expect(timeout).toHaveBeenLastCalledWith(20);
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return { ok: true, status: 200 };
      });
      await new ResendMailer('key', 'from@example.com').sendLoginLink('ana@example.com', 'https://x/login#token=t');
      expect(timeout).toHaveBeenLastCalledWith(10_000);
      // Notices (new-key alerts) use the same timeout.
      await new ResendMailer('key', 'from@example.com').sendNotice('ana@example.com', 'subject', 'text');
      expect(timeout).toHaveBeenLastCalledWith(10_000);
      vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason))));
      await expect(new ResendMailer('key', 'from@example.com', 20).sendNotice('ana@example.com', 'subject', 'text')).rejects.toThrow(/timeout|abort/i);
      expect(timeout).toHaveBeenLastCalledWith(20);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('only the Resend mailer emails; the log mailer (ALLOW_LOG_MAILER=1) prints whole notices to the server log', async () => {
    expect(new ResendMailer('key', 'from@example.com').emails).toBe(true);
    const m = new ConsoleMailer();
    expect(m.emails).toBe(false);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await m.sendNotice('ana@example.com', 'Treasury Console: new signing key for Ana', 'Key code: GABC DEFG\nTime: 2026-11-01 12:00 UTC');
    const line = String(printed.mock.calls.at(-1)![0]);
    expect(line).toContain('not emailed');
    expect(line).toContain('Treasury Console: new signing key for Ana');
    expect(line).toContain('Key code: GABC DEFG\nTime: 2026-11-01 12:00 UTC');
  });
});

describe('production-only behaviour', () => {
  it('has no confirm route without dev auth (it checks no organisation)', async () => {
    const cookie = await login();
    const r = await app.inject({ method: 'POST', url: '/v1/rounds/11111111-1111-1111-1111-111111111111/confirm', headers: { cookie, origin: CONSOLE }, payload: {} });
    expect(r.statusCode).toBe(404);
    expect(app.hasRoute({ method: 'POST', url: '/v1/rounds/:id/confirm' })).toBe(false);
  });

  it('sends HSTS when cookies are Secure, and not on local http', async () => {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).headers['strict-transport-security']).toBe('max-age=31536000');
    const local = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: false });
    expect((await local.inject({ method: 'GET', url: '/healthz' })).headers['strict-transport-security']).toBeUndefined();
    await local.close();
  });
});

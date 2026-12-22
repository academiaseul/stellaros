/**
 * Signed webhooks: who may manage them, what is sent (events read from the audit log, signed,
 * nothing private in them), how failures are retried and given up on, and where the server refuses
 * to send (private and internal addresses).
 */
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ApiKeyService } from '../src/api-keys.js';
import { AuthService, ConsoleMailer } from '../src/auth.js';
import { KernelService } from '../src/service.js';
import { createWebhookTransport, isPublicAddress } from '../src/webhook-transport.js';
import { MAX_WEBHOOKS_PER_ORG, WEBHOOK_BACKOFF_MS, WEBHOOK_EVENTS, WEBHOOK_KEEP_MS, WEBHOOK_MAX_ATTEMPTS, WebhookService, checkWebhookUrl, signWebhook, verifyWebhookSignature, type WebhookTransport } from '../src/webhooks.js';

const CONSOLE = 'https://console.test';
const SIGNING_KEY = 'test-webhook-signing-key-0123456789abcdef';
const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const payee = kp(8);
const keys = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };

let db: Db;
let chain: FakeChainAccess;
let now: Date;
let app: FastifyInstance;
let svc: KernelService;
let auth: AuthService;
let mailer: ConsoleMailer;
let hooks: WebhookService;
let org: string;
let other: string;
let wallet: string;
const people: Record<string, string> = {};
/** Every request the fake transport was asked to send, and what it answers next. */
let sent: { url: string; headers: Record<string, string>; body: string }[];
let answer: () => Promise<{ status: number }>;
const transport: WebhookTransport = async (req) => {
  sent.push({ url: req.url, headers: req.headers, body: req.body });
  return answer();
};
const later = (ms: number) => (now = new Date(now.getTime() + ms));

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  now = new Date('2026-12-22T12:00:00.000Z');
  sent = [];
  answer = async () => ({ status: 200 });
  chain = new FakeChainAccess('testnet');
  chain.addAccount({
    address: vault.publicKey(),
    sequence: 100n,
    balanceStroops: 500_000_000n,
    masterWeight: 0,
    thresholds: { low: 4, medium: 4, high: 8 },
    signers: [2, 3, 5, 6, 7].map((n, i) => ({ key: kp(n).publicKey(), weight: i < 2 ? 2 : 3, kind: 'ed25519' as const })),
  });
  chain.addAccount({ address: payee.publicKey(), sequence: 1n, balanceStroops: 0n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
  mailer = new ConsoleMailer();
  svc = new KernelService({ db, chain, now: () => now });
  auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now: () => now });
  hooks = new WebhookService(db, svc, { signingKey: SIGNING_KEY, transport, now: () => now });
  app = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: true, apiKeys: new ApiKeyService(db, svc, { now: () => now }), webhooks: hooks });

  const acme = await svc.bootstrapOrg({
    name: 'Acme',
    members: [['ana', 'approver'], ['ben', 'approver'], ['cy', 'owner'], ['dee', 'admin'], ['safe', 'admin'], ['pam', 'preparer']].map(([n, role]) => ({ displayName: n!, role: role as never, email: `${n}@acme.test` })),
  });
  org = acme.orgId;
  for (const m of acme.members) people[m.displayName] = m.personId;
  for (const [name, k] of Object.entries(keys))
    await svc.registerSigningKey({
      personId: people[name]!,
      publicKey: k.publicKey(),
      deviceClass: name === 'ana' ? 'in_app' : name === 'safe' ? 'hardware_other' : 'ledger',
      ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
      proof: sep53Sign(k, keyRegistrationMessage(people[name]!, k.publicKey())),
    });
  wallet = (await svc.importVault({ orgId: org, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' })).walletId;
  const beta = await svc.bootstrapOrg({ name: 'Beta', members: [{ displayName: 'bo', role: 'owner', email: 'bo@beta.test' }] });
  other = beta.orgId;
  people.bo = beta.members[0]!.personId;
});
afterEach(async () => {
  await app.close();
  await db.close();
});

async function login(email: string): Promise<string> {
  await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email } });
  await auth.settled();
  const token = mailer.sent.at(-1)!.link.split('#token=')[1]!;
  const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } });
  return (r.headers['set-cookie'] as string).split(';')[0]!;
}
const add = (cookie: string, body: Record<string, unknown> = { url: 'https://hooks.acme-pay.com/stellaros?token=s3cr3t' }, orgId = org) =>
  app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/webhooks`, headers: { cookie, origin: CONSOLE }, payload: body });
const code = (r: { json: () => { error?: { code?: string } } }) => r.json().error?.code;
const endpoint = (events?: string[], orgId = org, actor = people.cy!) => hooks.create({ orgId, actor, url: 'https://hooks.acme-pay.com/in?token=s3cr3t', ...(events ? { events } : {}) });
async function pay(idem = 'pay-1') {
  const p = await svc.proposePayment({ orgId: org, actor: people.pam!, walletId: wallet, idempotencyKey: idem, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '12.5', memo: 'salary-ana' });
  const round = await svc.getRound(people.ana!, p.roundId!);
  const sig = (who: 'ana' | 'ben') => (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(keys[who]);
  const sign = (who: 'ana' | 'ben') => svc.addSignature({ actor: people[who]!, roundId: p.roundId!, publicKey: keys[who].publicKey(), signature: sig(who) });
  return { ...p, roundId: p.roundId!, sign };
}
/** Run passes until one sends nothing. */
async function drain() {
  for (let i = 0; i < 20; i++) {
    const before = sent.length;
    await hooks.tick();
    if (sent.length === before) return;
  }
  throw new Error('still sending after 20 passes');
}
const events = () => sent.map((s) => JSON.parse(s.body) as { id: string; type: string; orgId: string; audit: { seq: number; hash: string } | null; actor: string; data: Record<string, unknown> });

describe('managing webhook addresses', () => {
  it('an owner with a fresh sign-in adds an address and gets its secret once; nothing stores the secret; the audit log names only the host', async () => {
    const r = await add(await login('cy@acme.test'));
    expect(r.statusCode).toBe(201);
    const e = r.json() as { id: string; url: string; events: null; secret: string };
    expect(e.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(e.events).toBeNull();
    const rows = JSON.stringify((await db.query('SELECT * FROM webhook_endpoints')).rows);
    expect(rows).not.toContain(e.secret);
    expect(rows).not.toContain(e.secret.slice(6));
    const log = await readChain(db, org);
    expect(verifyChain(log)).toMatchObject({ ok: true });
    const rec = log.find((a) => a.eventType === 'webhook.created')!;
    expect(rec).toMatchObject({ subjectRef: `webhook:${e.id}`, actor: `person:${people.cy}`, payload: { host: 'hooks.acme-pay.com', events: null } });
    expect(JSON.stringify(log)).not.toContain('s3cr3t'); // a token in the address stays out of the log
    expect(JSON.stringify(log)).not.toContain(e.secret);

    const list = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks`, headers: { cookie: await login('dee@acme.test') } });
    expect(list.json()).toMatchObject([{ id: e.id, url: 'https://hooks.acme-pay.com/stellaros?token=s3cr3t', deletedAt: null }]);
    expect(list.body).not.toContain('whsec_');
  });

  it('refuses other roles, other organisations, stale sign-ins, other origins, API keys and Bearer tokens', async () => {
    expect(code(await add(await login('ana@acme.test')))).toBe('FORBIDDEN');
    expect(code(await add(await login('pam@acme.test')))).toBe('FORBIDDEN');
    expect(code(await add(await login('bo@beta.test')))).toBe('NOT_A_MEMBER');
    const cy = await login('cy@acme.test');
    expect(code(await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks`, headers: { cookie: cy, origin: 'https://evil.test' }, payload: { url: 'https://a.example.org/x' } }))).toBe('BAD_ORIGIN');
    const key = (await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys`, headers: { cookie: cy, origin: CONSOLE }, payload: { name: 'k', scopes: ['propose', 'read'] } })).json().key as string;
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks`, headers: { authorization: `Bearer ${key}` } }))).toBe('API_KEY_SCOPE');
    expect(code(await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks`, headers: { authorization: `Bearer ${key}` }, payload: { url: 'https://hooks.acme-pay.com/in' } }))).toBe('API_KEY_SCOPE');
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks`, headers: { cookie: cy, authorization: 'Bearer something-else' } }))).toBe('API_KEY_SCOPE');
    later(16 * 60_000);
    expect(code(await add(cy))).toBe('STEP_UP_REQUIRED');
    expect((await db.query('SELECT 1 FROM webhook_endpoints')).rows).toHaveLength(0);
  });

  it('the body cannot name another organisation or person: the address belongs to the path’s organisation and the signed-in person', async () => {
    const r = await add(await login('cy@acme.test'), { url: 'https://hooks.acme-pay.com/in', orgId: other, org_id: other, actor: people.bo, createdBy: people.bo, secret: 'whsec_mine', cursorSeq: 0 });
    expect(r.statusCode).toBe(201);
    expect(r.json().secret).not.toBe('whsec_mine');
    const row = (await db.query<{ org_id: string; created_by: string; cursor_seq: number }>('SELECT org_id, created_by, cursor_seq FROM webhook_endpoints')).rows[0]!;
    expect(row).toMatchObject({ org_id: org, created_by: people.cy });
    expect(row.cursor_seq).toBeGreaterThan(0);
  });

  it('accepts only public https host names, and only known event types', async () => {
    const cy = await login('cy@acme.test');
    for (const url of [
      'http://hooks.acme-pay.com/in',
      'https://127.0.0.1/in',
      'https://10.0.0.5/in',
      'https://[::1]/in',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/in',
      'https://db.internal/in',
      'https://printer.local/in',
      'https://intranet/in',
      'https://user:pass@hooks.acme-pay.com/in',
      'https://hooks.acme-pay.com/in#frag',
      'ftp://hooks.acme-pay.com/in',
      'https://2130706433/in',
      'https://0x7f.0.0.1/in',
      `https://hooks.acme-pay.com/${'é'.repeat(400)}`, // 427 characters as typed, over 2000 as stored
    ])
      expect(code(await add(cy, { url })), url).toBe('BAD_URL');
    expect(code(await add(cy, { url: 'https://hooks.acme-pay.com/in', events: ['proposal.created', 'member.added'] }))).toBe('BAD_EVENTS');
    const ok = await add(cy, { url: 'https://hooks.acme-pay.com/in', events: ['transaction.confirmed', 'proposal.created', 'proposal.created'] });
    expect(ok.json().events).toEqual(['proposal.created', 'transaction.confirmed']);
    // Development only: with allowLocal a local address is taken; without it, never.
    expect(checkWebhookUrl('http://127.0.0.1:9000/hook', true)).toBe('http://127.0.0.1:9000/hook');
    expect(() => checkWebhookUrl('http://127.0.0.1:9000/hook')).toThrow(/https/);
    expect(() => checkWebhookUrl('http://10.0.0.5/hook', true)).toThrow(/https/);
  });

  it(`allows ${MAX_WEBHOOKS_PER_ORG} live addresses per organisation; deleting one frees a place and stops its deliveries`, async () => {
    const made: { id: string }[] = [];
    for (let i = 0; i < MAX_WEBHOOKS_PER_ORG; i++) made.push(await endpoint());
    await expect(endpoint()).rejects.toMatchObject({ code: 'TOO_MANY_WEBHOOKS', status: 409 });
    const p = await pay();
    await hooks.tick(); // queued and sent to all five
    expect(sent).toHaveLength(MAX_WEBHOOKS_PER_ORG * 2); // proposal.created and round.opened, each
    const cy = await login('cy@acme.test');
    answer = async () => ({ status: 500 });
    await p.sign('ana');
    expect(await hooks.tick()).toMatchObject({ retrying: MAX_WEBHOOKS_PER_ORG }); // all fail once and wait for a retry
    const before = sent.length;
    const del = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks/${made[0]!.id}/delete`, headers: { cookie: cy, origin: CONSOLE } });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks/${made[0]!.id}/delete`, headers: { cookie: cy, origin: CONSOLE } })).json()).toEqual(del.json());
    later(WEBHOOK_BACKOFF_MS[0]! + 1000);
    await hooks.tick();
    expect(sent.length - before).toBe(MAX_WEBHOOKS_PER_ORG - 1); // nothing more to the deleted one
    // What was waiting for it is cancelled, and only the origin of its address is kept.
    expect((await db.query<{ status: string; last_error: string }>('SELECT status, last_error FROM webhook_deliveries WHERE endpoint_id = $1 ORDER BY created_at DESC LIMIT 1', [made[0]!.id])).rows).toEqual([{ status: 'cancelled', last_error: 'endpoint_deleted' }]);
    const gone = (await hooks.list(org, people.cy!)).find((e) => e.id === made[0]!.id)!;
    expect(gone).toMatchObject({ url: 'https://hooks.acme-pay.com/', deletedAt: expect.any(String) });
    const shown = await hooks.deliveries(org, people.cy!, made[0]!.id);
    expect(shown.filter((d) => d.status !== 'delivered')).toMatchObject([{ eventType: 'signature.added', status: 'cancelled', lastError: 'endpoint_deleted', nextAttemptAt: null }]);
    expect(shown[0]!.eventType).toBe('signature.added'); // newest first
    await expect(endpoint()).resolves.toBeDefined();
    const log = (await readChain(db, org)).filter((a) => a.eventType === 'webhook.deleted');
    expect(log).toHaveLength(1);
    // Another organisation cannot see or delete it.
    const bo = await login('bo@beta.test');
    expect(code(await app.inject({ method: 'POST', url: `/v1/orgs/${other}/webhooks/${made[1]!.id}/delete`, headers: { cookie: bo, origin: CONSOLE } }))).toBe('NOT_FOUND');
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks/${made[1]!.id}/deliveries`, headers: { cookie: bo } }))).toBe('NOT_A_MEMBER');
  });
});

describe('replacing a signing secret', () => {
  const rotate = (cookie: string, id: string, orgId = org, origin = CONSOLE) => app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/webhooks/${id}/rotate-secret`, headers: { cookie, origin } });
  const sig = (i: number) => sent[i]!.headers['stellaros-signature']!;

  it('gives a new secret once, signs everything after it with the new one and nothing with the old, and stores neither', async () => {
    const cy = await login('cy@acme.test');
    const e = (await add(cy)).json() as { id: string; secret: string };
    await hooks.test(org, people.cy!, e.id);
    await hooks.tick();
    expect(verifyWebhookSignature(e.secret, sig(0), sent[0]!.body, { now })).toBe(true);

    later(60_000);
    const r = await rotate(cy, e.id);
    expect(r.statusCode).toBe(200);
    const fresh = r.json() as { id: string; secret: string; secretRotatedAt: string };
    expect(Object.keys(fresh).sort()).toEqual(['id', 'secret', 'secretRotatedAt']);
    expect(fresh).toMatchObject({ id: e.id, secretRotatedAt: now.toISOString() });
    expect(fresh.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(fresh.secret).not.toBe(e.secret);

    await hooks.test(org, people.cy!, e.id);
    await hooks.tick();
    expect(sent).toHaveLength(2);
    expect(verifyWebhookSignature(fresh.secret, sig(1), sent[1]!.body, { now })).toBe(true);
    expect(verifyWebhookSignature(e.secret, sig(1), sent[1]!.body, { now })).toBe(false);

    // Neither secret is in the database or the audit log; the log says who replaced it, and which time.
    const stored = JSON.stringify([(await db.query('SELECT * FROM webhook_endpoints')).rows, (await db.query('SELECT * FROM webhook_deliveries')).rows]);
    const log = await readChain(db, org);
    for (const secret of [e.secret, fresh.secret]) {
      expect(stored).not.toContain(secret.slice(6));
      expect(JSON.stringify(log)).not.toContain(secret.slice(6));
    }
    expect(verifyChain(log)).toMatchObject({ ok: true });
    expect(log.filter((a) => a.eventType === 'webhook.secret_rotated')).toMatchObject([{ subjectRef: `webhook:${e.id}`, actor: `person:${people.cy}`, payload: { version: 2 } }]);
    // The list says when, never the secret.
    const list = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks`, headers: { cookie: cy } });
    expect(list.json()).toMatchObject([{ id: e.id, secretRotatedAt: now.toISOString() }]);
    expect(list.body).not.toContain('whsec_');

    // Each call makes another secret, and only the latest signs.
    const third = (await rotate(cy, e.id)).json() as { secret: string };
    expect(new Set([e.secret, fresh.secret, third.secret]).size).toBe(3);
    await hooks.test(org, people.cy!, e.id);
    await hooks.tick();
    expect([e.secret, fresh.secret, third.secret].map((secret) => verifyWebhookSignature(secret, sig(2), sent[2]!.body, { now }))).toEqual([false, false, true]);
    // Another server with the same signing key works out the same secret: it depends on nothing but the key, the id and the count.
    const twin = new WebhookService(db, svc, { signingKey: SIGNING_KEY, transport, now: () => now });
    await hooks.test(org, people.cy!, e.id);
    await twin.tick();
    expect(verifyWebhookSignature(third.secret, sig(3), sent[3]!.body, { now })).toBe(true);
  });

  it('a delivery that was waiting or being retried is signed with the new secret on its next attempt, with the same body', async () => {
    const e = await endpoint();
    answer = async () => ({ status: 500 });
    await hooks.test(org, people.cy!, e.id);
    await hooks.tick();
    expect(verifyWebhookSignature(e.secret, sig(0), sent[0]!.body, { now })).toBe(true);
    const fresh = await hooks.rotateSecret(org, people.cy!, e.id);
    answer = async () => ({ status: 200 });
    later(WEBHOOK_BACKOFF_MS[0]! + 1000);
    await hooks.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(sent[1]!.headers['stellaros-delivery-attempt']).toBe('2');
    expect(verifyWebhookSignature(fresh.secret, sig(1), sent[1]!.body, { now })).toBe(true);
    expect(verifyWebhookSignature(e.secret, sig(1), sent[1]!.body, { now })).toBe(false);

    // A payment's events that were never sent before the change go out with the new secret too.
    const p = await pay();
    await p.sign('ana');
    const newest = await hooks.rotateSecret(org, people.cy!, e.id);
    const from = sent.length;
    await drain();
    expect(sent.length - from).toBeGreaterThanOrEqual(3);
    for (const s of sent.slice(from)) expect([newest.secret, fresh.secret].map((secret) => verifyWebhookSignature(secret, s.headers['stellaros-signature']!, s.body, { now }))).toEqual([true, false]);
  });

  it('replacing the secret gives a delivery no extra attempts: one on its last attempt is given up on if the receiver still refuses', async () => {
    const e = await endpoint();
    answer = async () => ({ status: 401 });
    await hooks.test(org, people.cy!, e.id);
    await hooks.tick();
    for (let attempt = 2; attempt < WEBHOOK_MAX_ATTEMPTS; attempt++) {
      later(WEBHOOK_BACKOFF_MS[attempt - 2]! + 1000);
      await hooks.tick();
    }
    expect(sent).toHaveLength(WEBHOOK_MAX_ATTEMPTS - 1);
    await hooks.rotateSecret(org, people.cy!, e.id);
    later(WEBHOOK_BACKOFF_MS[WEBHOOK_MAX_ATTEMPTS - 2]! + 1000);
    await hooks.tick();
    expect((await db.query('SELECT status, attempts, last_error FROM webhook_deliveries')).rows).toEqual([{ status: 'failed', attempts: WEBHOOK_MAX_ATTEMPTS, last_error: 'http_401' }]);
    answer = async () => ({ status: 200 });
    later(48 * 3600_000);
    await hooks.tick();
    expect(sent).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
    expect((await readChain(db, org)).some((a) => a.eventType === 'webhook.delivery_failed')).toBe(true);
  });

  it('changes one address only: another address, and another organisation’s, keep their secrets', async () => {
    const a = await endpoint();
    const b = await endpoint();
    const c = await endpoint(undefined, other, people.bo!);
    await hooks.rotateSecret(org, people.cy!, a.id);
    await hooks.test(org, people.cy!, b.id);
    await hooks.tick();
    await hooks.test(other, people.bo!, c.id);
    await hooks.tick();
    expect(verifyWebhookSignature(b.secret, sig(0), sent[0]!.body, { now })).toBe(true);
    expect(verifyWebhookSignature(c.secret, sig(1), sent[1]!.body, { now })).toBe(true);
    const versions = Object.fromEntries((await db.query<{ id: string; secret_version: number }>('SELECT id, secret_version FROM webhook_endpoints')).rows.map((r) => [r.id, r.secret_version]));
    expect(versions).toEqual({ [a.id]: 2, [b.id]: 1, [c.id]: 1 });
    // The other organisation's owner cannot replace this organisation's secret through the service either.
    await expect(hooks.rotateSecret(other, people.bo!, a.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(hooks.rotateSecret(org, people.bo!, a.id)).rejects.toMatchObject({ code: 'NOT_A_MEMBER' });
  });

  it('refuses other roles, other organisations, stale sign-ins, other origins, API keys, and an address that is deleted or not there', async () => {
    const cy = await login('cy@acme.test');
    const e = (await add(cy)).json() as { id: string; secret: string };
    expect(code(await rotate(await login('ana@acme.test'), e.id))).toBe('FORBIDDEN');
    expect(code(await rotate(await login('pam@acme.test'), e.id))).toBe('FORBIDDEN');
    const bo = await login('bo@beta.test');
    expect(code(await rotate(bo, e.id))).toBe('NOT_A_MEMBER');
    expect(code(await rotate(bo, e.id, other))).toBe('NOT_FOUND'); // their own organisation has no such address
    expect(code(await rotate(cy, e.id, org, 'https://evil.test'))).toBe('BAD_ORIGIN');
    expect(code(await rotate(cy, 'not-an-id'))).toBe('BAD_REQUEST');
    expect(code(await rotate(cy, '00000000-0000-4000-8000-000000000000'))).toBe('NOT_FOUND');
    const key = (await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys`, headers: { cookie: cy, origin: CONSOLE }, payload: { name: 'k', scopes: ['propose', 'read'] } })).json().key as string;
    expect(code(await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks/${e.id}/rotate-secret`, headers: { authorization: `Bearer ${key}` } }))).toBe('API_KEY_SCOPE');
    // An admin with a fresh sign-in can; a sign-in older than 15 minutes cannot.
    expect((await rotate(await login('dee@acme.test'), e.id)).statusCode).toBe(200);
    later(16 * 60_000);
    expect(code(await rotate(cy, e.id))).toBe('STEP_UP_REQUIRED');
    // Nothing above but the admin's call changed the secret.
    expect((await db.query<{ secret_version: number }>('SELECT secret_version FROM webhook_endpoints')).rows).toEqual([{ secret_version: 2 }]);
    const fresh = await login('cy@acme.test');
    await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks/${e.id}/delete`, headers: { cookie: fresh, origin: CONSOLE } });
    expect(code(await rotate(fresh, e.id))).toBe('NOT_FOUND');
    expect((await readChain(db, org)).filter((a) => a.eventType === 'webhook.secret_rotated')).toHaveLength(1);
  });

  it('an address made before secrets could be replaced keeps the secret it was given', async () => {
    const e = await endpoint();
    // Written out here on its own: what the first version of this server derived.
    const before = `whsec_${createHmac('sha256', SIGNING_KEY).update(`webhook-endpoint:${e.id}`).digest('base64url')}`;
    expect(e.secret).toBe(before);
    expect((await db.query('SELECT secret_version, secret_rotated_at FROM webhook_endpoints')).rows).toEqual([{ secret_version: 1, secret_rotated_at: null }]);
  });
});

describe('what is sent', () => {
  it('sends each step of a payment once, signed, in order, and every event names its audit record', async () => {
    const e = await endpoint();
    const p = await pay();
    await p.sign('ana');
    await p.sign('ben'); // threshold met: submitted
    await svc.confirmPending();
    expect(await hooks.tick()).toMatchObject({ failed: 0, retrying: 0 });
    expect(await hooks.tick()).toEqual({ queued: 0, delivered: 0, retrying: 0, failed: 0 }); // nothing is sent twice
    const got = events();
    expect(got.map((x) => x.type)).toEqual(['proposal.created', 'round.opened', 'signature.added', 'signature.added', 'round.submitted', 'transaction.confirmed']);
    const log = await readChain(db, org);
    for (const [i, ev] of got.entries()) {
      const rec = log.find((a) => a.seq === ev.audit!.seq)!;
      expect(rec).toMatchObject({ hash: ev.audit!.hash, eventType: ev.type, actor: ev.actor });
      expect(ev.orgId).toBe(org);
      expect(ev.id).toBe(`evt_${rec.hash.slice(0, 32)}`);
      const s = sent[i]!;
      expect(s.url).toBe('https://hooks.acme-pay.com/in?token=s3cr3t');
      expect(s.headers).toMatchObject({ 'content-type': 'application/json', 'stellaros-event-id': ev.id, 'stellaros-event-type': ev.type, 'stellaros-delivery-attempt': '1' });
      expect(verifyWebhookSignature(e.secret, s.headers['stellaros-signature']!, s.body, { now })).toBe(true);
    }
    expect(got[0]!.data).toEqual({ proposalId: p.proposalId, proposalState: expect.any(String) });
    expect(got[2]!.data).toEqual({ roundId: p.roundId, proposalId: p.proposalId, publicKey: keys.ana.publicKey(), txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    for (const ev of got) expect(ev.data.proposalId, ev.type).toBe(p.proposalId); // every event says which payment
    expect(got[5]!.data).toMatchObject({ proposalId: p.proposalId, proposalState: 'CONFIRMED', txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // Internal steps and other kinds of record are not events.
    expect(log.map((a) => a.eventType)).toContain('round.threshold_met');
    expect(got.map((x) => x.type)).not.toContain('round.threshold_met');
  });

  it('puts only ids, states, hashes and codes in an event: no amounts, addresses, memos, names or emails', async () => {
    await endpoint();
    const p = await pay();
    await p.sign('ana');
    await svc.inviteMember({ orgId: org, actor: people.cy!, email: 'new.person@acme.test', displayName: 'New Person', role: 'viewer' });
    await hooks.tick();
    const all = sent.map((s) => s.body).join('\n');
    for (const secret of ['12.5', payee.publicKey(), vault.publicKey(), 'salary-ana', 'acme.test', 'New Person', 'intent', 'explanation']) expect(all, secret).not.toContain(secret);
    for (const ev of events()) {
      expect(Object.keys(ev).sort()).toEqual(['actor', 'audit', 'createdAt', 'data', 'id', 'orgId', 'type']);
      for (const k of Object.keys(ev.data)) expect(['proposalId', 'roundId', 'proposalState', 'txHash', 'ledger', 'code', 'publicKey', 'outcome']).toContain(k);
      expect(WEBHOOK_EVENTS as readonly string[]).toContain(ev.type); // member.added is never sent
    }
  });

  it('hears only what happens after it was added, only its own organisation, and only the event types it asked for', async () => {
    const before = await pay('before');
    await before.sign('ana');
    await before.sign('ben');
    await svc.confirmPending();
    const all = await endpoint();
    const some = await endpoint(['transaction.confirmed']);
    await hooks.create({ orgId: other, actor: people.bo!, url: 'https://hooks.beta-pay.com/in' });
    await hooks.tick();
    expect(sent).toHaveLength(0); // the payment made before is not replayed
    const p = await pay('after');
    await p.sign('ana');
    await p.sign('ben');
    await svc.confirmPending();
    await drain();
    expect(sent.every((s) => s.url.startsWith('https://hooks.acme-pay.com/'))).toBe(true); // nothing to Beta
    const bySecret = (secret: string) => sent.filter((s) => verifyWebhookSignature(secret, s.headers['stellaros-signature']!, s.body, { now })).map((s) => JSON.parse(s.body).type);
    expect(bySecret(all.secret)).toHaveLength(6);
    expect(bySecret(some.secret)).toEqual(['transaction.confirmed']);
    expect(all.secret).not.toBe(some.secret); // one secret per address
  });

  it('says how a payment ended when it was rejected, cancelled or ran out of time, without the reason someone typed', async () => {
    await endpoint();
    const a = await pay('a');
    await svc.rejectRound({ actor: people.ana!, roundId: a.roundId, reason: 'wrong supplier, call Marta' });
    const b = await pay('b');
    await svc.cancelRound({ actor: people.cy!, roundId: b.roundId, reason: 'duplicate of invoice 77' });
    const c = await pay('c');
    later(8 * 24 * 3600_000);
    expect(await svc.sweep()).toMatchObject({ expired: 1 });
    await drain();
    const ends = events().filter((e) => /^round\.(rejected|cancelled|expired)$/.test(e.type));
    expect(ends.map((e) => [e.type, e.data.proposalId, e.data.roundId])).toEqual([
      ['round.rejected', a.proposalId, a.roundId],
      ['round.cancelled', b.proposalId, b.roundId],
      ['round.expired', c.proposalId, c.roundId],
    ]);
    expect(ends[0]!.actor).toBe(`person:${people.ana}`);
    const all = sent.map((s) => s.body).join('\n');
    expect(all).not.toContain('Marta');
    expect(all).not.toContain('invoice 77');
    expect(all).not.toContain('reason');
  });

  it('a payment proposed with an API key names the key, by its prefix only', async () => {
    await endpoint(['proposal.created']);
    const cy = await login('cy@acme.test');
    const k = (await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys`, headers: { cookie: cy, origin: CONSOLE }, payload: { name: 'billing', scopes: ['propose'] } })).json() as { key: string; prefix: string };
    const r = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/proposals`, headers: { authorization: `Bearer ${k.key}`, 'idempotency-key': 'api-key-pay-1' }, payload: { walletId: wallet, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '3' } });
    expect(r.statusCode, r.body).toBeLessThan(300);
    await hooks.tick();
    expect(events()).toMatchObject([{ type: 'proposal.created', actor: `apikey:${k.prefix}`, data: { proposalId: r.json().proposalId } }]);
    expect(sent[0]!.body).not.toContain(k.key);
    expect(sent[0]!.body).not.toContain('onBehalfOf');
  });

  it('a server without a signing key has no webhook routes', async () => {
    const bare = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: true });
    try {
      const cy = await login('cy@acme.test');
      expect((await bare.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks`, headers: { cookie: cy } })).statusCode).toBe(404);
      expect((await bare.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks`, headers: { cookie: cy, origin: CONSOLE }, payload: { url: 'https://hooks.acme-pay.com/in' } })).statusCode).toBe(404);
    } finally {
      await bare.close();
    }
  });

  it('a test event is signed like any other, and asking twice while one waits sends one', async () => {
    const cy = await login('cy@acme.test');
    const e = (await add(cy)).json() as { id: string; secret: string };
    const first = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks/${e.id}/test`, headers: { cookie: cy, origin: CONSOLE } });
    expect(first.statusCode).toBe(202);
    const again = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/webhooks/${e.id}/test`, headers: { cookie: cy, origin: CONSOLE } });
    expect(again.json()).toEqual(first.json());
    await hooks.tick();
    expect(events()).toMatchObject([{ type: 'webhook.test', id: first.json().eventId, audit: null, data: {} }]);
    expect(verifyWebhookSignature(e.secret, sent[0]!.headers['stellaros-signature']!, sent[0]!.body, { now })).toBe(true);
    const list = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks/${e.id}/deliveries`, headers: { cookie: cy } });
    expect(list.json()).toMatchObject([{ id: first.json().deliveryId, eventType: 'webhook.test', status: 'delivered', attempts: 1, lastStatus: 200, lastError: null, nextAttemptAt: null }]);
  });
});

describe('the console', () => {
  it('offers exactly the event types the server knows', async () => {
    const { WEBHOOK_EVENT_NAMES } = await import('../../console/src/events.js');
    expect([...WEBHOOK_EVENT_NAMES]).toEqual([...WEBHOOK_EVENTS]);
  });
});

describe('signatures', () => {
  it('verify only with the right secret, the exact body and a recent timestamp', () => {
    const t = Math.floor(now.getTime() / 1000);
    const header = signWebhook('whsec_a', t, '{"a":1}');
    expect(verifyWebhookSignature('whsec_a', header, '{"a":1}', { now })).toBe(true);
    expect(verifyWebhookSignature('whsec_b', header, '{"a":1}', { now })).toBe(false);
    expect(verifyWebhookSignature('whsec_a', header, '{"a":2}', { now })).toBe(false);
    expect(verifyWebhookSignature('whsec_a', header, '{"a":1}', { now: new Date(now.getTime() + 6 * 60_000) })).toBe(false); // replayed later
    expect(verifyWebhookSignature('whsec_a', header.replace(`t=${t}`, `t=${t + 1}`), '{"a":1}', { now })).toBe(false);
    for (const bad of ['', 'v1=abc', 't=abc,v1=00', `t=${t}`, `t=${t},v1=${'z'.repeat(64)}`]) expect(verifyWebhookSignature('whsec_a', bad, '{"a":1}', { now }), bad).toBe(false);
  });

  it('needs a signing key of at least 32 characters; the secret of an address depends on that key and on no stored secret', async () => {
    expect(() => new WebhookService(db, svc, { signingKey: 'short', transport })).toThrow(/32/);
    const e = await endpoint();
    const sameKey = new WebhookService(db, svc, { signingKey: SIGNING_KEY, transport, now: () => now });
    const otherKey = new WebhookService(db, svc, { signingKey: 'another-webhook-signing-key-0123456789ab', transport, now: () => now });
    await hooks.test(org, people.cy!, e.id);
    await sameKey.tick(); // another server with the same key signs with the same secret
    expect(verifyWebhookSignature(e.secret, sent[0]!.headers['stellaros-signature']!, sent[0]!.body, { now })).toBe(true);
    await hooks.test(org, people.cy!, e.id);
    await otherKey.tick(); // a server with another key does not
    expect(sent).toHaveLength(2);
    expect(verifyWebhookSignature(e.secret, sent[1]!.headers['stellaros-signature']!, sent[1]!.body, { now })).toBe(false);
  });
});

describe('failures', () => {
  it(`retries with growing waits, ${WEBHOOK_MAX_ATTEMPTS} attempts in all, then gives up and says so in the audit log`, async () => {
    const cy = await login('cy@acme.test');
    const e = (await add(cy, { url: 'https://hooks.acme-pay.com/in?token=s3cr3t', events: ['proposal.created'] })).json() as { id: string };
    answer = async () => ({ status: 503 });
    await pay();
    expect(await hooks.tick()).toMatchObject({ queued: 1, retrying: 1 });
    expect(await hooks.tick()).toMatchObject({ delivered: 0, retrying: 0, failed: 0 }); // not due yet
    for (let attempt = 2; attempt < WEBHOOK_MAX_ATTEMPTS; attempt++) {
      later(WEBHOOK_BACKOFF_MS[attempt - 2]! - 1000);
      expect((await hooks.tick()).retrying, `too early for attempt ${attempt}`).toBe(0);
      later(2000);
      answer = attempt % 2 ? async () => ({ status: 503 }) : async () => Promise.reject(new Error(`connect ECONNREFUSED https://hooks.acme-pay.com/in?token=s3cr3t`));
      expect((await hooks.tick()).retrying, `attempt ${attempt}`).toBe(1);
      // An error message that held the address is stored as a short code, never as it came.
      const stored = (await db.query<{ last_error: string }>('SELECT last_error FROM webhook_deliveries')).rows[0]!.last_error;
      expect(stored, `attempt ${attempt}`).toBe(attempt % 2 ? 'http_503' : 'network_error');
    }
    later(WEBHOOK_BACKOFF_MS[WEBHOOK_MAX_ATTEMPTS - 2]! + 1000);
    answer = async () => ({ status: 302 }); // a redirect is not followed: it is a failure
    expect(await hooks.tick()).toMatchObject({ failed: 1 });
    expect(sent).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
    expect(new Set(sent.map((s) => s.body)).size).toBe(1); // the same bytes every time
    expect(sent.map((s) => s.headers['stellaros-delivery-attempt'])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    later(48 * 3600_000);
    expect(await hooks.tick()).toEqual({ queued: 0, delivered: 0, retrying: 0, failed: 0 }); // given up: never sent again

    const list = (await app.inject({ method: 'GET', url: `/v1/orgs/${org}/webhooks/${e.id}/deliveries`, headers: { cookie: await login('cy@acme.test') } })).json();
    expect(list).toMatchObject([{ status: 'failed', attempts: WEBHOOK_MAX_ATTEMPTS, lastStatus: 302, lastError: 'http_302', deliveredAt: null, nextAttemptAt: null }]);
    const log = await readChain(db, org);
    expect(verifyChain(log)).toMatchObject({ ok: true });
    expect(log.filter((a) => a.eventType === 'webhook.delivery_failed')).toMatchObject([{ subjectRef: `webhook:${e.id}`, actor: 'system:webhooks', payload: { eventType: 'proposal.created', attempts: WEBHOOK_MAX_ATTEMPTS, error: 'http_302' } }]);
    // An error message that held the address never reaches the database or the log.
    expect(JSON.stringify((await db.query('SELECT last_error FROM webhook_deliveries')).rows)).not.toContain('s3cr3t');
    expect(JSON.stringify(log)).not.toContain('s3cr3t');
    // The failure record is not itself an event: no loop.
    expect((await db.query('SELECT 1 FROM webhook_deliveries')).rows).toHaveLength(1);
  });

  it('delivers on a later attempt, and a failing address does not stop delivery to another', async () => {
    const good = await endpoint(['proposal.created']);
    const bad = await hooks.create({ orgId: org, actor: people.cy!, url: 'https://down.acme-pay.com/in', events: ['proposal.created'] });
    answer = async () => (sent.at(-1)!.url.includes('down.') ? Promise.reject(new Error('timeout')) : { status: 204 });
    await pay();
    expect(await hooks.tick()).toMatchObject({ queued: 2, delivered: 1, retrying: 1 });
    answer = async () => ({ status: 200 });
    later(WEBHOOK_BACKOFF_MS[0]! + 1000);
    expect(await hooks.tick()).toMatchObject({ delivered: 1, retrying: 0 });
    const rows = (await db.query<{ endpoint_id: string; status: string; attempts: number; last_error: string | null }>('SELECT endpoint_id, status, attempts, last_error FROM webhook_deliveries ORDER BY attempts')).rows;
    expect(rows).toEqual([
      { endpoint_id: good.id, status: 'delivered', attempts: 1, last_error: null },
      { endpoint_id: bad.id, status: 'delivered', attempts: 2, last_error: null },
    ]);
  });

  it('a slow address holds back only itself: other addresses are sent to meanwhile, and it gets one request at a time', async () => {
    await hooks.create({ orgId: org, actor: people.cy!, url: 'https://slow.acme-pay.com/in' });
    await hooks.create({ orgId: other, actor: people.bo!, url: 'https://hooks.beta-pay.com/in' });
    let release = () => {};
    const gate = new Promise<void>((ok) => (release = ok));
    answer = async () => {
      if (sent.at(-1)!.url.includes('slow.')) await gate;
      return { status: 200 };
    };
    const p = await pay(); // two events for Acme's slow address
    await svc.inviteMember({ orgId: other, actor: people.bo!, email: 'x@beta.test', displayName: 'X', role: 'viewer' }).catch(() => undefined);
    await hooks.test(other, people.bo!, (await hooks.list(other, people.bo!))[0]!.id);
    const pass = hooks.tick();
    await expect.poll(() => sent.some((s) => s.url.includes('beta-pay'))).toBe(true); // Beta's went out while Acme's hangs
    expect(sent.filter((s) => s.url.includes('slow.'))).toHaveLength(1); // one at a time to one address
    release();
    expect(await pass).toMatchObject({ delivered: 3, retrying: 0 });
    expect(events().filter((e) => e.data.proposalId === p.proposalId).map((e) => e.type)).toEqual(['proposal.created', 'round.opened']); // still in order
  });

  it('never makes more attempts than the maximum, even when the server stopped in the middle of the last one', async () => {
    const e = await endpoint(['proposal.created']);
    await pay();
    answer = async () => ({ status: 500 });
    await hooks.tick();
    // The server died during attempt 8: the attempt is counted, its result was never stored.
    await db.query(`UPDATE webhook_deliveries SET attempts = $1, next_attempt_at = $2`, [WEBHOOK_MAX_ATTEMPTS, now.toISOString()]);
    const before = sent.length;
    later(61_000);
    expect(await hooks.tick()).toMatchObject({ failed: 1, delivered: 0, retrying: 0 });
    expect(sent).toHaveLength(before); // no ninth request
    expect(await hooks.deliveries(org, people.cy!, e.id)).toMatchObject([{ status: 'failed', attempts: WEBHOOK_MAX_ATTEMPTS, lastError: 'interrupted' }]);
    expect((await readChain(db, org)).filter((a) => a.eventType === 'webhook.delivery_failed')).toMatchObject([{ payload: { error: 'interrupted', attempts: WEBHOOK_MAX_ATTEMPTS } }]);
  });

  it('a transport that never answers cannot stop the worker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await endpoint(['proposal.created']);
      await pay();
      answer = () => new Promise(() => {}); // never settles
      const pass = hooks.tick();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await pass).toMatchObject({ retrying: 1 });
      expect((await db.query<{ last_error: string }>('SELECT last_error FROM webhook_deliveries')).rows).toEqual([{ last_error: 'timeout' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finished deliveries are deleted 30 days after they finished; waiting ones are kept', async () => {
    const DAY = 24 * 3600_000;
    const e = await endpoint(['proposal.created', 'round.opened']);
    await pay();
    answer = async () => (JSON.parse(sent.at(-1)!.body).type === 'round.opened' ? { status: 500 } : { status: 200 });
    await hooks.tick(); // proposal.created delivered now; round.opened waits behind it and then fails
    await hooks.tick();
    const park = () => db.query(`UPDATE webhook_deliveries SET next_attempt_at = $1 WHERE status = 'pending'`, [new Date(now.getTime() + 365 * DAY).toISOString()]);
    const listed = async () => (await hooks.deliveries(org, people.cy!, e.id)).map((d) => [d.eventType, d.status]).sort();
    await park();
    later(30 * DAY - 2 * 3600_000);
    await hooks.tick();
    expect(await listed()).toEqual([['proposal.created', 'delivered'], ['round.opened', 'pending']]); // not yet
    later(3 * 3600_000);
    await hooks.tick();
    expect(await listed()).toEqual([['round.opened', 'pending']]);
    // The 30 days run from the finish, not from when the event was queued: a late result stays listed.
    answer = async () => ({ status: 200 });
    await db.query(`UPDATE webhook_deliveries SET next_attempt_at = $1`, [now.toISOString()]);
    later(2 * 3600_000);
    await hooks.tick();
    expect(await listed()).toEqual([['round.opened', 'delivered']]);
  });

  it('two workers at once send each delivery once', async () => {
    await endpoint(['proposal.created', 'round.opened']);
    await pay();
    const second = new WebhookService(db, svc, { signingKey: SIGNING_KEY, transport, now: () => now });
    await Promise.all([hooks.tick(), second.tick(), hooks.tick()]);
    await hooks.tick();
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((s) => s.headers['stellaros-event-id'])).size).toBe(2);
    expect((await db.query('SELECT 1 FROM webhook_deliveries')).rows).toHaveLength(2);
  });
});

describe('where the server sends (the transport)', () => {
  it('knows public addresses from private, loopback, link-local and reserved ones', () => {
    for (const a of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2a00:1450:4001:81b::200e']) expect(isPublicAddress(a), a).toBe(true);
    for (const a of [
      '127.0.0.1', '127.8.9.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.1',
      '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1',
      'not-an-address', '', '1.2.3',
    ])
      expect(isPublicAddress(a), a).toBe(false);
  });

  it('refuses a name that resolves to a private address, before any connection, and plain http', async () => {
    let server: Server | undefined;
    const hits: string[] = [];
    try {
      server = createServer((req, res) => {
        hits.push(req.url ?? '');
        res.end('ok');
      });
      await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
      const port = (server.address() as AddressInfo).port;
      const req = { headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 2000 };
      const resolvesTo = (...addresses: string[]) => createWebhookTransport({ resolve: async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })) });
      await expect(resolvesTo('127.0.0.1')({ ...req, url: `https://hooks.acme-pay.com:${port}/in` })).rejects.toThrow('blocked_address');
      await expect(resolvesTo('93.184.216.34', '10.0.0.7')({ ...req, url: `https://hooks.acme-pay.com:${port}/in` })).rejects.toThrow('blocked_address'); // one private address is enough
      await expect(resolvesTo('::ffff:127.0.0.1')({ ...req, url: `https://hooks.acme-pay.com:${port}/in` })).rejects.toThrow('blocked_address');
      await expect(createWebhookTransport()({ ...req, url: `https://127.0.0.1:${port}/in` })).rejects.toThrow('blocked_address');
      await expect(createWebhookTransport()({ ...req, url: `https://[::1]:${port}/in` })).rejects.toThrow('blocked_address');
      await expect(createWebhookTransport()({ ...req, url: `http://hooks.acme-pay.com:${port}/in` })).rejects.toThrow('not_https');
      await expect(createWebhookTransport({ resolve: async () => Promise.reject(new Error('ENOTFOUND')) })({ ...req, url: 'https://nowhere.acme-pay.com/in' })).rejects.toThrow('dns_error');
      expect(hits).toEqual([]); // nothing reached the local server

      // Development only: with allowLocal the same local server is reached, signed headers and all.
      const local = createWebhookTransport({ allowLocal: true });
      expect(await local({ ...req, url: `http://127.0.0.1:${port}/hook?x=1`, headers: { ...req.headers, 'stellaros-event-id': 'evt_1' } })).toEqual({ status: 200 });
      expect(hits).toEqual(['/hook?x=1']);
    } finally {
      await new Promise((ok) => server?.close(ok));
    }
  });

  it('connects to the address it checked: the name is looked up once, and a second checked address is tried when the first is down', async () => {
    let server: Server | undefined;
    const hosts: (string | undefined)[] = [];
    try {
      server = createServer((req, res) => {
        hosts.push(req.headers.host);
        res.end('ok');
      });
      await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
      const port = (server.address() as AddressInfo).port;
      let lookups = 0;
      const send = (addresses: string[]) =>
        createWebhookTransport({
          allowLocal: true,
          resolve: async () => {
            lookups++;
            return addresses.map((address) => ({ address, family: 4 }));
          },
        })({ url: `http://hooks.acme-pay.com:${port}/in`, headers: {}, body: '{}', timeoutMs: 3000 });
      // The name does not exist in DNS: only the injected answer can have led to the local server.
      expect(await send(['127.0.0.1'])).toEqual({ status: 200 });
      expect(lookups).toBe(1);
      expect(hosts).toEqual([`hooks.acme-pay.com:${port}`]);
      expect(await send(['127.0.0.9', '127.0.0.1'])).toEqual({ status: 200 }); // nothing listens on the first
      expect(lookups).toBe(2);
    } finally {
      await new Promise((ok) => server?.close(ok));
    }
  });

  it('always answers within its time limit: a slow name lookup, and a receiver that switches protocols', async () => {
    let raw: NetServer | undefined;
    try {
      const slowDns = createWebhookTransport({ allowLocal: true, resolve: () => new Promise((ok) => setTimeout(() => ok([{ address: '127.0.0.1', family: 4 }]), 1500)) });
      const started = Date.now();
      await expect(slowDns({ url: 'http://hooks.acme-pay.com:9/in', headers: {}, body: '{}', timeoutMs: 200 })).rejects.toThrow('timeout');
      expect(Date.now() - started).toBeLessThan(1000);

      raw = createNetServer((socket) => socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')));
      await new Promise<void>((ok) => raw!.listen(0, '127.0.0.1', ok));
      const port = (raw.address() as AddressInfo).port;
      await expect(createWebhookTransport({ allowLocal: true })({ url: `http://127.0.0.1:${port}/in`, headers: {}, body: '{}', timeoutMs: 1000 })).rejects.toThrow(/^(http_101|no_response)$/);
    } finally {
      await new Promise((ok) => (raw ? raw.close(ok) : ok(undefined)));
    }
  });

  it('an address this machine cannot connect to at all fails the attempt, not the server; a body that never ends does not matter', async () => {
    // This name has only an IPv6 address. Where the machine has no IPv6 the connection is refused on
    // the spot, which used to surface as an error nobody listened for. (No packet leaves in the
    // test either way: the port is closed or the address unreachable.)
    const v6only = createWebhookTransport({ resolve: async () => [{ address: '2001:db8::1', family: 6 }] });
    await expect(v6only({ url: 'https://v6only.acme-pay.com/in', headers: {}, body: '{}', timeoutMs: 300 })).rejects.toThrow('blocked_address'); // documentation range: refused
    const local6 = createWebhookTransport({ allowLocal: true, resolve: async () => [{ address: '2001:db8::1', family: 6 }, { address: '2001:db8::2', family: 6 }] });
    await expect(local6({ url: 'http://v6only.acme-pay.com:9/in', headers: {}, body: '{}', timeoutMs: 300 })).rejects.toThrow(/^[a-z0-9_]+$/);
    // A header the request cannot be built with is a failed attempt too.
    await expect(createWebhookTransport({ allowLocal: true })({ url: 'http://127.0.0.1:9/in', headers: { 'x-bad': 'line\nbreak' }, body: '{}', timeoutMs: 300 })).rejects.toThrow('bad_request');

    let server: Server | undefined;
    try {
      server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('never finished'); // the body is left open
      });
      await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
      const port = (server.address() as AddressInfo).port;
      expect(await createWebhookTransport({ allowLocal: true })({ url: `http://127.0.0.1:${port}/in`, headers: {}, body: '{}', timeoutMs: 1000 })).toEqual({ status: 200 });
    } finally {
      server?.closeAllConnections();
      await new Promise((ok) => server?.close(ok));
    }
  });

  it('does not follow a redirect, and gives up on a receiver that does not answer in time', async () => {
    let server: Server | undefined;
    const hits: string[] = [];
    try {
      server = createServer((req, res) => {
        hits.push(req.url ?? '');
        if (req.url === '/redirect') res.writeHead(302, { location: '/secret-admin' }).end();
        else if (req.url === '/slow') setTimeout(() => res.end('late'), 1500);
        else res.end('ok');
      });
      await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
      const port = (server.address() as AddressInfo).port;
      const local = createWebhookTransport({ allowLocal: true });
      const req = { headers: {}, body: '{}', timeoutMs: 300 };
      expect(await local({ ...req, url: `http://127.0.0.1:${port}/redirect` })).toEqual({ status: 302 });
      expect(hits).toEqual(['/redirect']); // the Location was not requested
      await expect(local({ ...req, url: `http://127.0.0.1:${port}/slow` })).rejects.toThrow('timeout');
      await expect(local({ ...req, url: 'http://127.0.0.1:1/closed' })).rejects.toThrow('econnrefused');
    } finally {
      await new Promise((ok) => server?.close(ok));
    }
  });
});

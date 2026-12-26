/**
 * API keys for systems (developer API, phase 1): creation from the console, what a key can do
 * (propose, read), and above all what it cannot: sign, reject, manage keys, cross organisations,
 * leave its vaults, or outlive its revocation or its creator's role.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { API_KEY_RATE_PER_MINUTE, ApiKeyService, MAX_API_KEYS_PER_ORG } from '../src/api-keys.js';
import { AuthService, ConsoleMailer, hashToken } from '../src/auth.js';
import { KeyRegistrationService } from '../src/key-registration.js';
import { KernelService } from '../src/service.js';
import { VaultSetupService } from '../src/vault-setup.js';

const CONSOLE = 'https://console.test';
const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vaultA = kp(1);
const vaultB = kp(9);
const payee = kp(8);
const signerKeys: Record<string, Keypair> = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };

let db: Db;
let chain: FakeChainAccess;
let keys: ApiKeyService;
let now: Date;
let app: FastifyInstance;
let svc: KernelService;
let auth: AuthService;
let mailer: ConsoleMailer;
let org: string;
let other: string;
let walletA: string;
let walletB: string;
const people: Record<string, string> = {};

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  now = new Date('2026-12-21T12:00:00.000Z');
  chain = new FakeChainAccess('testnet');
  for (const v of [vaultA, vaultB])
    chain.addAccount({
      address: v.publicKey(),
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
  keys = new ApiKeyService(db, svc, { now: () => now });
  // The production wiring of server.ts: every optional service is on, development shortcuts are off.
  app = buildApp(svc, {
    devAuth: false,
    auth,
    consoleOrigin: CONSOLE,
    cookieSecure: true,
    apiKeys: keys,
    keyRegistration: new KeyRegistrationService(db, svc, mailer, { now: () => now, log: () => {} }),
    vaultSetup: new VaultSetupService(db, chain, svc, { now: () => now, fund: async () => {}, pollMs: 5 }),
  });

  const acme = await svc.bootstrapOrg({
    name: 'Acme',
    members: [['ana', 'approver'], ['ben', 'approver'], ['cy', 'owner'], ['dee', 'admin'], ['safe', 'admin'], ['pam', 'preparer']].map(([n, role]) => ({ displayName: n!, role: role as never, email: `${n}@acme.test` })),
  });
  org = acme.orgId;
  for (const m of acme.members) people[m.displayName] = m.personId;
  for (const [name, k] of Object.entries(signerKeys))
    await svc.registerSigningKey({
      personId: people[name]!,
      publicKey: k.publicKey(),
      deviceClass: name === 'ana' ? 'in_app' : name === 'safe' ? 'hardware_other' : 'ledger',
      ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
      proof: sep53Sign(k, keyRegistrationMessage(people[name]!, k.publicKey())),
    });
  walletA = (await svc.importVault({ orgId: org, actor: people.cy!, address: vaultA.publicKey(), purpose: 'operating' })).walletId;
  walletB = (await svc.importVault({ orgId: org, actor: people.cy!, address: vaultB.publicKey(), purpose: 'reserve' })).walletId;
  const beta = await svc.bootstrapOrg({ name: 'Beta', members: [{ displayName: 'bo', role: 'owner', email: 'bo@beta.test' }] });
  other = beta.orgId;
  people.bo = beta.members[0]!.personId;
});
afterEach(async () => {
  await app.close();
  await db.close();
});

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
async function login(email: string): Promise<string> {
  await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email } });
  await auth.settled();
  const token = mailer.sent.at(-1)!.link.split('#token=')[1]!;
  const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } });
  return (r.headers['set-cookie'] as string).split(';')[0]!;
}
const createKey = (cookie: string, body: Record<string, unknown> = { name: 'billing', scopes: ['propose', 'read'] }, orgId = org) =>
  app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/api-keys`, headers: { cookie, origin: CONSOLE }, payload: body });
async function newKey(body?: Record<string, unknown>): Promise<{ id: string; key: string; prefix: string }> {
  const r = await createKey(await login('cy@acme.test'), body);
  expect(r.statusCode).toBe(201);
  return r.json();
}
const propose = (key: string, idem: string, walletId = walletA, orgId = org) =>
  app.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/proposals`,
    headers: { ...bearer(key), 'idempotency-key': idem },
    payload: { walletId, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '3', memo: 'INV-42' },
  });
const code = (r: { json: () => { error?: { code?: string } } }) => r.json().error?.code;

describe('creating API keys', () => {
  it('an owner with a fresh sign-in gets the key once; only its hash is stored; the audit log names it', async () => {
    const r = await createKey(await login('cy@acme.test'));
    expect(r.statusCode).toBe(201);
    const k = r.json() as { id: string; key: string; prefix: string; scopes: string[]; walletIds: null };
    expect(k.key).toMatch(/^sos_test_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(k.key.slice(9, 17)).toBe(k.prefix);
    expect(k.scopes).toEqual(['propose', 'read']);
    const row = (await db.query<Record<string, unknown>>('SELECT * FROM api_keys')).rows[0]!;
    expect(row.key_hash).toBe(hashToken(k.key));
    expect(JSON.stringify(row)).not.toContain(k.key);
    const chain = await readChain(db, org);
    expect(verifyChain(chain)).toMatchObject({ ok: true });
    const rec = chain.find((a) => a.eventType === 'api_key.created')!;
    expect(rec).toMatchObject({ subjectRef: `apikey:${k.prefix}`, actor: `person:${people.cy}` });
    expect(JSON.stringify(chain)).not.toContain(k.key);

    const list = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/api-keys`, headers: { cookie: await login('dee@acme.test') } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject([{ id: k.id, prefix: k.prefix, name: 'billing', revokedAt: null }]);
    expect(list.body).not.toContain(k.key);
  });

  it('refuses approvers and preparers, other organisations, stale sign-ins, other origins and bad input', async () => {
    expect(code(await createKey(await login('ana@acme.test')))).toBe('FORBIDDEN');
    expect(code(await createKey(await login('pam@acme.test')))).toBe('FORBIDDEN');
    expect(code(await createKey(await login('bo@beta.test')))).toBe('NOT_A_MEMBER');
    const cy = await login('cy@acme.test');
    expect((await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys`, headers: { cookie: cy, origin: 'https://evil.test' }, payload: { name: 'x', scopes: ['read'] } })).statusCode).toBe(403);
    expect((await createKey(cy, { name: 'x', scopes: ['sign'] })).statusCode).toBe(400);
    expect((await createKey(cy, { name: 'x', scopes: [] })).statusCode).toBe(400);
    // A vault of another organisation, or one that does not exist.
    expect(code(await createKey(cy, { name: 'x', scopes: ['read'], walletIds: ['11111111-1111-4111-8111-111111111111'] }))).toBe('BAD_WALLETS');
    now = new Date(now.getTime() + 16 * 60 * 1000);
    expect(code(await createKey(cy))).toBe('STEP_UP_REQUIRED');
    expect((await db.query('SELECT 1 FROM api_keys')).rows).toHaveLength(0);
  });

  it(`allows ${MAX_API_KEYS_PER_ORG} active keys per organisation; revoking one frees a place`, async () => {
    const cy = await login('cy@acme.test');
    const ids: string[] = [];
    for (let i = 0; i < MAX_API_KEYS_PER_ORG; i++) ids.push((await createKey(cy, { name: `k${i}`, scopes: ['read'] })).json().id);
    expect(code(await createKey(cy))).toBe('TOO_MANY_API_KEYS');
    expect((await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys/${ids[0]}/revoke`, headers: { cookie: cy, origin: CONSOLE }, payload: {} })).statusCode).toBe(200);
    expect((await createKey(cy)).statusCode).toBe(201);
  });
});

describe('what a key can do', () => {
  it('proposes a payment and reads it back; the audit record names the key and the person it acts for', async () => {
    const k = await newKey();
    const r = await propose(k.key, 'invoice-0042-run');
    expect(r.statusCode).toBe(201);
    const { proposalId, roundId } = r.json() as { proposalId: string; roundId: string };
    expect(roundId).toBeTruthy();
    // A retried request gives the same proposal, not a second payment.
    expect((await propose(k.key, 'invoice-0042-run')).json().proposalId).toBe(proposalId);
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(1);
    expect((await db.query<{ api_key_id: string }>('SELECT api_key_id FROM proposals')).rows[0]!.api_key_id).toBe(k.id);

    const got = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals/${proposalId}`, headers: bearer(k.key) });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({ proposalId, roundId });
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals`, headers: bearer(k.key) })).json()).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/wallets`, headers: bearer(k.key) })).json()).toHaveLength(2);
    const audit = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/audit`, headers: bearer(k.key) });
    expect(audit.statusCode).toBe(200);

    const chain = await readChain(db, org);
    expect(verifyChain(chain)).toMatchObject({ ok: true });
    const rec = chain.find((a) => a.eventType === 'proposal.created')!;
    expect(rec.actor).toBe(`apikey:${k.prefix}`);
    expect(rec.payload).toMatchObject({ onBehalfOf: `person:${people.cy}` });
    expect((await db.query<{ last_used_at: unknown }>('SELECT last_used_at FROM api_keys')).rows[0]!.last_used_at).not.toBeNull();
  });

  it('keeps to its scopes', async () => {
    const readOnly = await newKey({ name: 'reports', scopes: ['read'] });
    expect(code(await propose(readOnly.key, 'read-only-try'))).toBe('API_KEY_SCOPE');
    const proposeOnly = await newKey({ name: 'payouts', scopes: ['propose'] });
    expect((await propose(proposeOnly.key, 'propose-only-ok')).statusCode).toBe(201);
    for (const url of [`/v1/orgs/${org}/proposals`, `/v1/orgs/${org}/wallets`, `/v1/orgs/${org}/audit`])
      expect(code(await app.inject({ method: 'GET', url, headers: bearer(proposeOnly.key) }))).toBe('API_KEY_SCOPE');
  });

  it('keeps to its vaults', async () => {
    const full = await newKey();
    const onB = (await propose(full.key, 'vault-b-payment', walletB)).json() as { proposalId: string };
    const k = await newKey({ name: 'ops only', scopes: ['propose', 'read'], walletIds: [walletA] });
    expect(code(await propose(k.key, 'other-vault-try', walletB))).toBe('API_KEY_SCOPE');
    const mine = (await propose(k.key, 'own-vault-ok')).json() as { proposalId: string };
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals/${onB.proposalId}`, headers: bearer(k.key) }))).toBe('API_KEY_SCOPE');
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals/${mine.proposalId}`, headers: bearer(k.key) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals`, headers: bearer(k.key) })).json().map((p: { proposalId: string }) => p.proposalId)).toEqual([mine.proposalId]);
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/wallets`, headers: bearer(k.key) })).json().map((w: { walletId: string }) => w.walletId)).toEqual([walletA]);
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${org}/audit`, headers: bearer(k.key) }))).toBe('API_KEY_SCOPE');
  });
});

describe('what a key can never do', () => {
  it('cannot sign, reject, cancel, get a signing ticket or read a round, even with a valid signature', async () => {
    const k = await newKey();
    const { roundId } = (await propose(k.key, 'never-signs-0001')).json() as { roundId: string };
    const txXdr = (await db.query<{ tx_xdr: string }>('SELECT tx_xdr FROM signing_rounds WHERE id = $1', [roundId])).rows[0]!.tx_xdr;
    const signature = (TransactionBuilder.fromXDR(txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(signerKeys.cy!);
    const tries = [
      app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/signatures`, headers: bearer(k.key), payload: { publicKey: signerKeys.cy!.publicKey(), signature } }),
      app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/reject`, headers: bearer(k.key), payload: {} }),
      app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/cancel`, headers: bearer(k.key), payload: {} }),
      app.inject({ method: 'GET', url: `/v1/rounds/${roundId}`, headers: bearer(k.key) }),
    ];
    for (const r of await Promise.all(tries)) {
      expect(r.statusCode).toBe(403);
      expect(code(r)).toBe('API_KEY_SCOPE');
    }
    expect((await app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/ticket`, headers: { ...bearer(k.key), origin: CONSOLE }, payload: {} })).statusCode).toBe(403);
    expect((await db.query('SELECT 1 FROM signatures')).rows).toHaveLength(0);
    expect((await db.query<{ state: string }>('SELECT state FROM signing_rounds WHERE id = $1', [roundId])).rows[0]!.state).toBe('open');
  });

  it('cannot manage keys, members, vaults or signing keys', async () => {
    const k = await newKey();
    const tries: [string, string, Record<string, unknown>?][] = [
      ['POST', `/v1/orgs/${org}/api-keys`, { name: 'child', scopes: ['propose'] }],
      ['GET', `/v1/orgs/${org}/api-keys`],
      ['POST', `/v1/orgs/${org}/api-keys/${k.id}/revoke`, {}],
      ['POST', `/v1/orgs/${org}/members`, { email: 'mallory@evil.test', displayName: 'Mallory', role: 'owner' }],
      ['GET', `/v1/orgs/${org}/members`],
      ['POST', `/v1/orgs/${org}/wallets/import`, { address: vaultA.publicKey(), purpose: 'operating' }],
      ['GET', '/v1/me'],
    ];
    for (const [method, url, payload] of tries) {
      const r = await app.inject({ method: method as 'GET', url, headers: { ...bearer(k.key), origin: CONSOLE }, ...(payload ? { payload } : {}) });
      expect([401, 403], `${method} ${url}`).toContain(r.statusCode);
    }
    expect((await db.query('SELECT 1 FROM api_keys')).rows).toHaveLength(1);
    expect((await db.query('SELECT 1 FROM memberships WHERE org_id = $1', [org])).rows).toHaveLength(6);
  });

  it('cannot reach another organisation', async () => {
    const k = await newKey();
    expect(code(await propose(k.key, 'cross-org-try-01', walletA, other))).toBe('API_KEY_SCOPE');
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${other}/audit`, headers: bearer(k.key) }))).toBe('API_KEY_SCOPE');
  });

  it('stops at once when revoked, and when its creator is no longer an owner or admin', async () => {
    const k = await newKey();
    expect((await propose(k.key, 'before-revoke-01')).statusCode).toBe(201);
    const dee = await login('dee@acme.test');
    const rev = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys/${k.id}/revoke`, headers: { cookie: dee, origin: CONSOLE }, payload: {} });
    expect(rev.statusCode).toBe(200);
    expect((await propose(k.key, 'after-revoke-001')).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals`, headers: bearer(k.key) })).statusCode).toBe(401);
    const chain = await readChain(db, org);
    expect(chain.find((a) => a.eventType === 'api_key.revoked')).toMatchObject({ subjectRef: `apikey:${k.prefix}`, actor: `person:${people.dee}` });
    expect(verifyChain(chain)).toMatchObject({ ok: true });
    // Revoking twice changes nothing and writes no second record.
    await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys/${k.id}/revoke`, headers: { cookie: dee, origin: CONSOLE }, payload: {} });
    expect((await readChain(db, org)).filter((a) => a.eventType === 'api_key.revoked')).toHaveLength(1);

    const k2 = await newKey({ name: 'second', scopes: ['propose'] });
    await db.query(`UPDATE memberships SET role = 'viewer' WHERE org_id = $1 AND person_id = $2`, [org, people.cy]);
    expect(code(await propose(k2.key, 'creator-demoted-1'))).toBe('API_KEY_SCOPE');
  });

  it('answers 401 to unknown, malformed and tampered keys, and never treats a key as a signing ticket', async () => {
    const k = await newKey();
    for (const bad of ['sos_test_00000000_' + 'A'.repeat(43), k.key.slice(0, -1) + (k.key.endsWith('A') ? 'B' : 'A'), 'sos_test_', 'sos_test_' + 'x'.repeat(400)])
      expect((await propose(bad, 'bad-key-attempt')).statusCode, bad.slice(0, 24)).toBe(401);
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(0);
  });

  it(`is limited to ${API_KEY_RATE_PER_MINUTE} requests a minute`, async () => {
    const k = await newKey({ name: 'busy', scopes: ['read'] });
    const get = () => app.inject({ method: 'GET', url: `/v1/orgs/${org}/wallets`, headers: bearer(k.key) });
    for (let i = 0; i < API_KEY_RATE_PER_MINUTE; i++) expect((await get()).statusCode).toBe(200);
    const over = await get();
    expect(over.statusCode).toBe(429);
    expect(code(over)).toBe('RATE_LIMITED');
    now = new Date(now.getTime() + 60_000);
    expect((await get()).statusCode).toBe(200);
  });
});

describe('review findings (21 December 2026): each of these was possible before the fix', () => {
  it('ignores organisation, actor, key and origin sent in the body: the proposal and its audit record stay the key\'s', async () => {
    const k = await newKey({ name: 'payouts', scopes: ['propose'] });
    const r = await app.inject({
      method: 'POST',
      url: `/v1/orgs/${org}/proposals`,
      headers: { ...bearer(k.key), 'idempotency-key': 'body-override-01' },
      payload: { walletId: walletA, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '3', orgId: other, actor: people.pam, apiKey: null, origin: 'ui', idempotencyKey: 'someone-elses-key' },
    });
    expect(r.statusCode).toBe(201);
    const row = (await db.query<{ org_id: string; created_by: string; api_key_id: string; origin: string; idempotency_key: string }>('SELECT org_id, created_by, api_key_id, origin, idempotency_key FROM proposals')).rows[0]!;
    expect(row).toMatchObject({ org_id: org, created_by: people.cy, api_key_id: k.id, origin: 'api', idempotency_key: 'body-override-01' });
    const rec = (await readChain(db, org)).find((a) => a.eventType === 'proposal.created')!;
    expect(rec.actor).toBe(`apikey:${k.prefix}`);
    expect(rec.payload).toMatchObject({ onBehalfOf: `person:${people.cy}` });
    expect((await readChain(db, other)).filter((a) => a.eventType === 'proposal.created')).toHaveLength(0);
  });

  it('a signed-in person cannot name another organisation or another person in the body (members, signatures)', async () => {
    // Bo owns Beta only. Naming Acme and its owner in the body must not add anyone to Acme.
    const bo = await login('bo@beta.test');
    const invite = await app.inject({
      method: 'POST',
      url: `/v1/orgs/${other}/members`,
      headers: { cookie: bo, origin: CONSOLE },
      payload: { email: 'mallory@evil.test', displayName: 'Mallory', role: 'viewer', orgId: org, actor: people.cy },
    });
    expect(invite.statusCode).toBe(201);
    expect((await db.query('SELECT 1 FROM memberships WHERE org_id = $1', [org])).rows).toHaveLength(6);
    expect((await db.query('SELECT 1 FROM memberships WHERE org_id = $1', [other])).rows).toHaveLength(2);

    // Ben cannot add Cy's signature by naming Cy as the actor.
    const k = await newKey();
    const { roundId } = (await propose(k.key, 'actor-in-body-01')).json() as { roundId: string };
    const txXdr = (await db.query<{ tx_xdr: string }>('SELECT tx_xdr FROM signing_rounds WHERE id = $1', [roundId])).rows[0]!.tx_xdr;
    const signature = (TransactionBuilder.fromXDR(txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(signerKeys.cy!);
    const ben = await login('ben@acme.test');
    const sign = await app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/signatures`, headers: { cookie: ben, origin: CONSOLE }, payload: { publicKey: signerKeys.cy!.publicKey(), signature, actor: people.cy, roundId } });
    expect(sign.statusCode).toBeGreaterThanOrEqual(400);
    expect((await db.query('SELECT 1 FROM signatures')).rows).toHaveLength(0);
  });

  it('a retry with someone else\'s Idempotency-Key answers 409 and shows nothing of the proposal', async () => {
    const full = await newKey();
    const onB = (await propose(full.key, 'invoice-2026-0001', walletB)).json() as { proposalId: string };
    const limited = await newKey({ name: 'ops only', scopes: ['propose'], walletIds: [walletA] });
    const replay = await propose(limited.key, 'invoice-2026-0001', walletA);
    expect(replay.statusCode).toBe(409);
    expect(code(replay)).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(replay.body).not.toContain(onB.proposalId);
    expect(replay.body).not.toContain(vaultB.publicKey());
    // Another key on the same vault does not get it either; the key that made it does.
    const second = await newKey({ name: 'second', scopes: ['propose'] });
    expect((await propose(second.key, 'invoice-2026-0001', walletB)).statusCode).toBe(409);
    expect((await propose(full.key, 'invoice-2026-0001', walletB)).json().proposalId).toBe(onB.proposalId);
    // The same key with another amount is another request: 409, not "created".
    const other = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/proposals`, headers: { ...bearer(full.key), 'idempotency-key': 'invoice-2026-0001' }, payload: { walletId: walletB, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '777', memo: 'INV-42' } });
    expect(code(other)).toBe('IDEMPOTENCY_KEY_REUSED');
    // "3" and "3.0000000" are the same amount.
    const sameAmount = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/proposals`, headers: { ...bearer(full.key), 'idempotency-key': 'invoice-2026-0001' }, payload: { walletId: walletB, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '3.0000000', memo: 'INV-42' } });
    expect(sameAmount.json().proposalId).toBe(onB.proposalId);
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(1);
  });

  it('lists a vault-limited key\'s proposals even when newer ones on other vaults fill the page', async () => {
    const limited = await newKey({ name: 'ops only', scopes: ['propose', 'read'], walletIds: [walletA] });
    const mine = (await propose(limited.key, 'older-on-vault-a')).json() as { proposalId: string };
    now = new Date(now.getTime() + 1000);
    const full = await newKey();
    await propose(full.key, 'newer-on-vault-b', walletB);
    // A page of one: without the vault filter in the query, the newer proposal on vault B would fill it.
    expect((await svc.listProposals(org, people.cy!, [walletA], 1)).map((p) => p.proposalId)).toEqual([mine.proposalId]);
    expect((await svc.listProposals(org, people.cy!, undefined, 1))).toHaveLength(1);
  });

  it('creates nothing when the key is revoked while the request waits on the chain', async () => {
    const k = await newKey();
    const real = chain.getAccount.bind(chain);
    let revoked = false;
    chain.getAccount = (async (...a: Parameters<typeof real>) => {
      if (!revoked) {
        revoked = true;
        await keys.revoke(org, people.dee!, k.id);
      }
      return real(...a);
    }) as typeof chain.getAccount;
    const r = await propose(k.key, 'revoked-mid-flight');
    expect(revoked).toBe(true);
    expect(r.statusCode).toBe(401);
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(0);
    expect((await readChain(db, org)).filter((a) => a.eventType === 'proposal.created')).toHaveLength(0);
  });

  it('stops when its creator leaves the organisation', async () => {
    const k = await newKey();
    await db.query('DELETE FROM memberships WHERE org_id = $1 AND person_id = $2', [org, people.cy]);
    expect(code(await propose(k.key, 'creator-left-0001'))).toBe('API_KEY_SCOPE');
    expect(code(await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals`, headers: bearer(k.key) }))).toBe('API_KEY_SCOPE');
  });

  it('creating and revoking a key roll back when their audit record cannot be written', async () => {
    let fail = false;
    const failing = (d: Db): Db => ({
      query: async <T>(sql: string, params: unknown[] = []) => {
        if (fail && sql.startsWith('INSERT INTO audit_records')) throw new Error('audit write failed');
        return d.query<T>(sql, params);
      },
      tx: (fn) => d.tx((t) => fn(failing(t))),
      close: () => d.close(),
    });
    const svc2 = new ApiKeyService(failing(db), svc, { now: () => now });
    fail = true;
    await expect(svc2.create({ orgId: org, actor: people.cy!, name: 'x', scopes: ['read'] })).rejects.toThrow('audit write failed');
    expect((await db.query('SELECT 1 FROM api_keys')).rows).toHaveLength(0);
    fail = false;
    const k = await svc2.create({ orgId: org, actor: people.cy!, name: 'x', scopes: ['read'] });
    fail = true;
    await expect(svc2.revoke(org, people.cy!, k.id)).rejects.toThrow('audit write failed');
    expect((await db.query<{ revoked_at: unknown }>('SELECT revoked_at FROM api_keys')).rows[0]!.revoked_at).toBeNull();
  });

  it('refuses a key, alone or with an owner\'s session, on the signing-ticket, key-registration, vault-setup and logout routes', async () => {
    const k = await newKey();
    const cy = await login('cy@acme.test');
    const { roundId } = (await propose(k.key, 'ticket-routes-001')).json() as { roundId: string };
    const routes: [string, string][] = [
      ['POST', `/v1/rounds/${roundId}/ticket`],
      ['POST', `/v1/orgs/${org}/key-registration/ticket`],
      ['GET', '/v1/key-registration'],
      ['GET', '/v1/vault-setup'],
      ['POST', '/v1/vault-setup/build'],
      ['POST', '/v1/auth/logout'],
    ];
    for (const [method, url] of routes)
      for (const extra of [{}, { cookie: cy }]) {
        const r = await app.inject({ method: method as 'GET', url, headers: { ...bearer(k.key), origin: CONSOLE, ...extra }, ...(method === 'POST' ? { payload: {} } : {}) });
        expect(r.statusCode, `${method} ${url}`).toBe(403);
        expect(code(r), `${method} ${url}`).toBe('API_KEY_SCOPE');
      }
    expect((await db.query('SELECT 1 FROM signing_tickets')).rows).toHaveLength(0);
    expect((await db.query('SELECT 1 FROM key_registration_tickets')).rows).toHaveLength(0);
    // The owner's session survived the logout attempts.
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie: cy } })).statusCode).toBe(200);
  });

  it('counts refused requests towards the rate limit', async () => {
    const k = await newKey({ name: 'reports', scopes: ['read'] });
    for (let i = 0; i < API_KEY_RATE_PER_MINUTE; i++) expect(code(await propose(k.key, `refused-${String(i).padStart(4, '0')}`))).toBe('API_KEY_SCOPE');
    expect((await propose(k.key, 'refused-over-limit')).statusCode).toBe(429);
  });
});

describe('a payment amount is a decimal string, never a JSON number', () => {
  const body = (amount: unknown) => ({ walletId: walletA, destination: payee.publicKey(), asset: { code: 'XLM' }, amount, memo: 'INV-42' });
  const asKey = (key: string, idem: string, amount: unknown) =>
    app.inject({ method: 'POST', url: `/v1/orgs/${org}/proposals`, headers: { ...bearer(key), 'idempotency-key': idem }, payload: body(amount) });
  const asSession = (cookie: string, idem: string, amount: unknown) =>
    app.inject({ method: 'POST', url: `/v1/orgs/${org}/proposals`, headers: { cookie, origin: CONSOLE, 'idempotency-key': idem }, payload: body(amount) });

  it('refuses a JSON number with 400 for an API key and for a signed-in person, and creates nothing', async () => {
    const { key } = await newKey();
    const cy = await login('cy@acme.test');
    for (const amount of [250, 12.5, 0.1, 1e21, null, true, ['250'], { value: '250' }]) {
      for (const r of [await asKey(key, 'invoice-number-0001', amount), await asSession(cy, 'invoice-number-0002', amount)]) {
        expect(r.statusCode, JSON.stringify(amount)).toBe(400);
        expect(code(r)).toBe('BAD_REQUEST');
        expect(r.json().error.message).toMatch(/^body\/amount must be a string, not /);
      }
    }
    expect((await asKey(key, 'invoice-number-0001', 250)).json().error.message).toBe('body/amount must be a string, not a number');
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(0);
  });

  it('still accepts the same amount as a decimal string with 201, from both callers', async () => {
    const { key } = await newKey();
    const byKey = await asKey(key, 'invoice-string-0001', '250');
    expect(byKey.statusCode).toBe(201);
    // One open payment per vault at a time, so the signed-in person pays from the other vault.
    const bySession = await app.inject({
      method: 'POST',
      url: `/v1/orgs/${org}/proposals`,
      headers: { cookie: await login('cy@acme.test'), origin: CONSOLE, 'idempotency-key': 'invoice-string-0002' },
      payload: { ...body('12.5'), walletId: walletB },
    });
    expect(bySession.statusCode).toBe(201);
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(2);
  });

  it('checks every typed field of a JSON body as it was sent, and still converts query strings', async () => {
    const { key } = await newKey();
    const send = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/v1/orgs/${org}/proposals`, headers: { ...bearer(key), 'idempotency-key': 'invoice-types-0001' }, payload });
    const memo = await send({ ...body('3'), memo: 42 });
    expect(memo.statusCode).toBe(400);
    expect(memo.json().error.message).toBe('body/memo must be a string, not a number');
    const asset = await send({ ...body('3'), asset: { code: 123 } });
    expect(asset.json().error.message).toBe('body/asset/code must be a string, not a number');
    const scopes = await createKey(await login('cy@acme.test'), { name: 'x', scopes: 'read' });
    expect(scopes.statusCode).toBe(400);
    expect(scopes.json().error.message).toBe('body/scopes must be an array, not a string');
    // Everything in a URL is text, so `limit=1` is still read as the integer 1.
    expect((await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals?limit=1`, headers: bearer(key) })).statusCode).toBe(200);
  });
});

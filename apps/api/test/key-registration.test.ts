/**
 * Production signing-key registration (ADR 023): a one-time registration link from the console, used
 * by the signing page. Issuance, scope (both ways), lifetime, proof, conflicts, audit, rollback,
 * alerts, the declared-hardware switch (D1), the development-only route (D4) and the members list.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyFingerprint, keyRegistrationMessage, keyRegistrationMessageV2, sep53Sign, sep53Verify, type KeyRegistrationFields } from '@stellaros/kernel';
import { buildApp } from '../src/app.js';
import { AuthService, ConsoleMailer, hashToken, type Mailer } from '../src/auth.js';
import { KeyRegistrationService, type RegistrationMethod } from '../src/key-registration.js';
import { KernelService } from '../src/service.js';
import { VaultSetupService, type PlanMember } from '../src/vault-setup.js';

const CONSOLE = 'https://console.test';
const SIGNER = 'https://sign.example.test';
const START = new Date('2026-11-01T12:00:00.000Z');

let raw: Db;
let now: Date;
let chain: FakeChainAccess;
let mailer: ConsoleMailer;
/** When set, the audit insert for this org fails (to prove the registration rolls back). */
let failAuditFor: string | null;
/** When set, every statement run inside a transaction is recorded here (to check lock order). */
let sqlLog: string[] | null = null;
let log: string[];
let ctx: ReturnType<typeof build>;
const people: Record<string, string> = {};
const orgs: Record<string, string> = {};

/** Pass-through Db that can make one org's audit insert fail. */
const watched = (d: Db, inTx = false): Db => ({
  query: async <T>(sql: string, params: unknown[] = []) => {
    if (inTx) sqlLog?.push(sql.replace(/\s+/g, ' ').trim());
    if (sql.startsWith('INSERT INTO audit_records') && params[0] === failAuditFor) throw new Error('audit write failed');
    return d.query<T>(sql, params);
  },
  tx: (fn) => d.tx((t) => fn(watched(t, true))),
  close: () => d.close(),
});

/** The production wiring (devAuth off) over the shared database and chain. */
function build(opts: { allowDeclaredHardware?: boolean; alerts?: Mailer; devAuth?: boolean } = {}) {
  const db = watched(raw);
  const svc = new KernelService({ db, chain, now: () => now, ...(opts.allowDeclaredHardware ? { allowDeclaredHardware: true } : {}) });
  const auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now: () => now });
  const kr = new KeyRegistrationService(db, svc, opts.alerts ?? mailer, { now: () => now, log: (l) => log.push(l) });
  const vs = new VaultSetupService(db, chain, svc, {
    now: () => now,
    fund: async (pub) => chain.addAccount({ address: pub, sequence: 500n, balanceStroops: 100_000_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] }),
    pollMs: 5,
  });
  const app = buildApp(svc, { devAuth: opts.devAuth ?? false, auth, consoleOrigin: CONSOLE, cookieSecure: true, corsOrigins: [SIGNER], keyRegistration: kr, vaultSetup: vs });
  return { svc, auth, kr, vs, app };
}

beforeEach(async () => {
  raw = await createPgliteDb();
  await migrate(raw);
  now = START;
  chain = new FakeChainAccess('testnet');
  mailer = new ConsoleMailer();
  failAuditFor = null;
  sqlLog = null;
  log = [];
  ctx = build();
  const acme = await ctx.svc.bootstrapOrg({
    name: 'Acme',
    members: [
      ['Ana', 'approver'],
      ['Ben', 'approver'],
      ['Cy', 'owner'],
      ['Dee', 'admin'],
      ['Safe', 'admin'],
      ['Pam', 'preparer'],
      ['Vic', 'viewer'],
    ].map(([n, role]) => ({ displayName: n!, role: role as never, email: `${n!.toLowerCase()}@acme.test` })),
  });
  orgs.acme = acme.orgId;
  for (const m of acme.members) people[m.displayName.toLowerCase()] = m.personId;
  const beta = await ctx.svc.bootstrapOrg({ name: 'Beta', members: [{ displayName: 'Bo', role: 'owner', email: 'bo@beta.test' }, { displayName: 'Eve', role: 'admin', email: 'eve@beta.test' }] });
  orgs.beta = beta.orgId;
  for (const m of beta.members) people[m.displayName.toLowerCase()] = m.personId;
  // Ana also belongs to Beta. Gamma is an org she is not in.
  await ctx.svc.inviteMember({ orgId: beta.orgId, actor: people.bo!, email: 'ana@acme.test', displayName: 'Ana', role: 'approver' });
  const gamma = await ctx.svc.bootstrapOrg({ name: 'Gamma', members: [{ displayName: 'Gus', role: 'owner', email: 'gus@gamma.test' }] });
  orgs.gamma = gamma.orgId;
  people.gus = gamma.members[0]!.personId;
});
afterEach(async () => {
  await ctx.app.close();
});

const app = () => ctx.app;
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

/** Sign in through an email link: the session cookie, with a fresh last_auth_at. */
async function login(email: string): Promise<string> {
  await app().inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email } });
  await ctx.auth.settled();
  const token = mailer.sent.at(-1)!.link.split('#token=')[1]!;
  const r = await app().inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } });
  return (r.headers['set-cookie'] as string).split(';')[0]!;
}
/** The console asks for a registration link. */
const mint = (cookie: string, orgId = orgs.acme!, headers: Record<string, string> = {}) =>
  app().inject({ method: 'POST', url: `/v1/orgs/${orgId}/key-registration/ticket`, headers: { cookie, origin: CONSOLE, ...headers }, payload: {} });
async function ticketFor(email: string, orgId = orgs.acme!): Promise<string> {
  const r = await mint(await login(email), orgId);
  expect(r.statusCode).toBe(201);
  return (r.json() as { ticket: string }).ticket;
}

interface Info {
  displayName: string;
  personId: string;
  network: 'testnet' | 'mainnet';
  nonce: string;
  expiresAt: string;
  declaredHardwareAllowed: boolean;
}
async function info(ticket: string): Promise<Info> {
  const r = await app().inject({ method: 'GET', url: '/v1/key-registration', headers: bearer(ticket) });
  expect(r.statusCode).toBe(200);
  return r.json() as Info;
}
const deviceFor = (method: RegistrationMethod, declared: boolean): KeyRegistrationFields['device'] => (method === 'in_app' ? 'in_app' : declared ? 'hardware_other' : 'external_wallet');
/** What the signing page sends: it builds the v2 message itself from the link's details and signs it. */
async function bodyFor(ticket: string, k: Keypair, o: { method?: RegistrationMethod; declaredHardware?: boolean; device?: KeyRegistrationFields['device']; over?: Partial<KeyRegistrationFields>; signer?: Keypair } = {}) {
  const method = o.method ?? 'freighter';
  const i = await info(ticket);
  const message = keyRegistrationMessageV2({ network: i.network, person: i.personId, key: k.publicKey(), device: o.device ?? deviceFor(method, o.declaredHardware === true), nonce: i.nonce, expires: i.expiresAt, ...o.over });
  return { publicKey: k.publicKey(), method, ...(o.declaredHardware !== undefined ? { declaredHardware: o.declaredHardware } : {}), proof: sep53Sign(o.signer ?? k, message) };
}
const post = (ticket: string, body: unknown) => app().inject({ method: 'POST', url: '/v1/key-registration', headers: bearer(ticket), payload: body as Record<string, unknown> });
const registerWith = async (ticket: string, k: Keypair, o: Parameters<typeof bodyFor>[2] = {}) => post(ticket, await bodyFor(ticket, k, o));

const ticketRow = async (ticket: string) =>
  (await raw.query<{ used_at: Date | null; public_key: string | null }>('SELECT used_at, public_key FROM key_registration_tickets WHERE token_hash = $1', [hashToken(ticket)])).rows[0]!;
const keyRow = async (k: Keypair) =>
  (await raw.query<{ person_id: string; device_class: string; declared_hardware: boolean; registered_via: string; message: string | null; proof: string | null; signer_role: string | null; created_at: Date }>('SELECT * FROM signing_keys WHERE public_key = $1', [k.publicKey()])).rows[0];
const registered = async (orgId: string) => (await readChain(raw, orgId)).filter((r) => r.eventType === 'signing_key.registered');
const auditCount = async () => Number((await raw.query<{ n: string }>('SELECT count(*)::text AS n FROM audit_records')).rows[0]!.n);
const devRegister = (who: string, k: Keypair, deviceClass: 'in_app' | 'ledger' = 'ledger') =>
  ctx.svc.registerSigningKey({ personId: people[who]!, publicKey: k.publicKey(), deviceClass, proof: sep53Sign(k, keyRegistrationMessage(people[who]!, k.publicKey())) });
const errorCode = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;

/** Minimal real rows so a payment signing ticket can reference an open round in Acme. */
async function makeRound(): Promise<string> {
  const id = crypto.randomUUID();
  const walletId = crypto.randomUUID();
  const proposalId = crypto.randomUUID();
  await raw.query(`INSERT INTO wallets (id, org_id, kind, purpose, address, status, observed, checker_report) VALUES ($1, $2, 'vault_g', 'operating', $3, 'active', '{}', '{}')`, [walletId, orgs.acme, Keypair.random().publicKey()]);
  await raw.query(`INSERT INTO proposals (id, org_id, wallet_id, intent_type, origin, created_by, idempotency_key, state) VALUES ($1, $2, $3, 'Payment', 'api', $4, $5, 'SIGNING')`, [proposalId, orgs.acme, walletId, people.ana, proposalId]);
  await raw.query(`INSERT INTO proposal_revisions (proposal_id, rev, intent, explanation, explanation_hash, explain_context) VALUES ($1, 1, '{}', '{}', 'eh', '{}')`, [proposalId]);
  await raw.query(`INSERT INTO signing_rounds (id, proposal_id, rev, tx_xdr, tx_hash, slot, seq, min_seq, required, max_time, state) VALUES ($1, $2, 1, 'x', 'h', 1, 2, 1, 'medium', '2030-01-01T00:00:00Z', 'open')`, [id, proposalId]);
  return id;
}

// ---------------------------------------------------------------------------------------------
describe('asking for a registration link (console)', () => {
  it('needs the session cookie, the console origin and a sign-in less than 15 minutes old', async () => {
    const none = await app().inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/key-registration/ticket`, headers: { origin: CONSOLE }, payload: {} });
    expect(none.statusCode).toBe(401);
    expect(errorCode(none)).toBe('UNAUTHENTICATED');

    const cookie = await login('ana@acme.test');
    for (const headers of [{ origin: 'https://evil.test' }, { origin: SIGNER }]) {
      const r = await mint(cookie, orgs.acme, headers);
      expect(r.statusCode).toBe(403);
      expect(errorCode(r)).toBe('BAD_ORIGIN');
    }
    const noOrigin = await app().inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/key-registration/ticket`, headers: { cookie }, payload: {} });
    expect(errorCode(noOrigin)).toBe('BAD_ORIGIN');

    now = new Date(START.getTime() + 14 * 60_000);
    const ok = await mint(cookie);
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toEqual({ ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString() });

    // The same session, 16 minutes after its sign-in: a fresh sign-in is needed first (step-up).
    now = new Date(START.getTime() + 16 * 60_000);
    const stale = await mint(cookie);
    expect(stale.statusCode).toBe(403);
    expect(errorCode(stale)).toBe('STEP_UP_REQUIRED');
    expect((await app().inject({ method: 'GET', url: '/v1/me', headers: { cookie } })).statusCode).toBe(200); // still signed in
    expect((await mint(await login('ana@acme.test'))).statusCode).toBe(201);
    // Only the hash of a link is stored.
    const rows = await raw.query<{ token_hash: string; nonce: string; session_hash: string }>('SELECT token_hash, nonce, session_hash FROM key_registration_tickets ORDER BY created_at');
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]!.token_hash).toBe(hashToken((ok.json() as { ticket: string }).ticket));
    expect(rows.rows[0]!.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(rows.rows[0]!.session_hash).toBe(hashToken(decodeURIComponent(cookie.split('=')[1]!)));
  });

  it('cannot be asked for with a Bearer token (any ticket) or the development header', async () => {
    const cookie = await login('ana@acme.test');
    const link = (await mint(cookie).then((r) => r.json())) as { ticket: string };
    for (const headers of [bearer(link.ticket), bearer('anything')]) {
      const withCookie = await mint(cookie, orgs.acme, headers);
      expect(withCookie.statusCode).toBe(403);
      expect(errorCode(withCookie)).toBe('TICKET_SCOPE');
      const alone = await app().inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/key-registration/ticket`, headers: { origin: CONSOLE, ...headers }, payload: {} });
      expect(errorCode(alone)).toBe('TICKET_SCOPE');
    }
    // Production ignores the development header; even with development auth on, a link needs a real session.
    const dev = { 'x-dev-person': people.ana!, origin: CONSOLE };
    expect((await app().inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/key-registration/ticket`, headers: dev, payload: {} })).statusCode).toBe(401);
    const devCtx = build({ devAuth: true });
    try {
      const r = await devCtx.app.inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/key-registration/ticket`, headers: dev, payload: {} });
      expect(r.statusCode).toBe(401);
      expect(errorCode(r)).toBe('UNAUTHENTICATED');
    } finally {
      await devCtx.app.close();
    }
    expect((await raw.query('SELECT 1 FROM key_registration_tickets')).rows).toHaveLength(1);
  });

  it('is only for owners, admins and approvers of that org', async () => {
    for (const who of ['cy', 'dee', 'ana']) expect((await mint(await login(`${who}@acme.test`))).statusCode).toBe(201);
    for (const who of ['pam', 'vic']) {
      const r = await mint(await login(`${who}@acme.test`));
      expect(r.statusCode).toBe(403);
      expect(errorCode(r)).toBe('FORBIDDEN');
    }
    const elsewhere = await mint(await login('ana@acme.test'), orgs.gamma);
    expect(elsewhere.statusCode).toBe(403);
    expect(errorCode(elsewhere)).toBe('NOT_A_MEMBER');
  });

  it('is limited to 5 an hour per person', async () => {
    const cookie = await login('ana@acme.test');
    for (let i = 0; i < 5; i++) expect((await mint(cookie)).statusCode).toBe(201);
    const sixth = await mint(cookie);
    expect(sixth.statusCode).toBe(429);
    expect(errorCode(sixth)).toBe('RATE_LIMITED');
    expect((await mint(await login('ben@acme.test'))).statusCode).toBe(201); // per person
    now = new Date(START.getTime() + 61 * 60_000);
    expect((await mint(await login('ana@acme.test'))).statusCode).toBe(201);
  });

  it('is refused once the person has 5 keys, and the limit also holds inside the registration', async () => {
    for (let i = 0; i < 4; i++) await devRegister('ana', Keypair.random());
    const cookie = await login('ana@acme.test');
    const [t1, t2] = await Promise.all([mint(cookie), mint(cookie)]).then((rs) => rs.map((r) => (r.json() as { ticket: string }).ticket));
    const fifth = Keypair.random();
    expect((await registerWith(t1!, fifth)).statusCode).toBe(201);
    // Both links were issued at 4 keys; the second cannot add a sixth key.
    const sixth = Keypair.random();
    const over = await registerWith(t2!, sixth);
    expect(over.statusCode).toBe(409);
    expect(errorCode(over)).toBe('KEY_LIMIT');
    expect(await keyRow(sixth)).toBeUndefined();
    expect((await ticketRow(t2!)).used_at).toBeNull();
    const more = await mint(cookie);
    expect(more.statusCode).toBe(409);
    expect(errorCode(more)).toBe('KEY_LIMIT');
    // A key the person already has is not a new key: the limit does not apply.
    const again = await registerWith(t2!, fifth);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'already_registered' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('adding a teammate who can hold a key (review finding SEC-1)', () => {
  const invite = (cookie: string, body: { email: string; displayName: string; role: string }) =>
    app().inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/members`, headers: { cookie, origin: CONSOLE }, payload: body });

  it('needs a sign-in less than 15 minutes old for an owner, admin or approver, like a registration link', async () => {
    // A stolen admin cookie, long after its sign-in, cannot add a look-alike approver with the thief's email.
    const cookie = await login('dee@acme.test');
    now = new Date(START.getTime() + 60 * 60_000);
    for (const role of ['approver', 'admin']) {
      const r = await invite(cookie, { email: 'ana.perez@attacker.test', displayName: 'Ana', role });
      expect(r.statusCode).toBe(403);
      expect(errorCode(r)).toBe('STEP_UP_REQUIRED');
    }
    expect((await raw.query("SELECT 1 FROM persons WHERE email = 'ana.perez@attacker.test'")).rows).toEqual([]);
    // Roles that can never hold a vault key need no fresh sign-in.
    expect((await invite(cookie, { email: 'reader@acme.test', displayName: 'Reader', role: 'viewer' })).statusCode).toBe(201);
    // After a fresh sign-in, the same request works.
    const fresh = await login('dee@acme.test');
    expect((await invite(fresh, { email: 'new.approver@acme.test', displayName: 'Nina', role: 'approver' })).statusCode).toBe(201);
  });

  it('the new-key alert names the person with their email, so a look-alike name stands out', async () => {
    // An admin (signed in just now) adds a second "Ana" with another address; that person registers a key.
    expect((await app().inject({ method: 'POST', url: `/v1/orgs/${orgs.acme}/members`, headers: { cookie: await login('dee@acme.test'), origin: CONSOLE }, payload: { email: 'ana.perez@other.test', displayName: 'Ana', role: 'approver' } })).statusCode).toBe(201);
    const k = Keypair.random();
    expect((await registerWith(await ticketFor('ana.perez@other.test'), k)).statusCode).toBe(201);
    await ctx.kr.settled();
    expect(mailer.notices.length).toBeGreaterThan(1);
    for (const n of mailer.notices) expect(n.text).toContain('A new signing key was registered for Ana (ana.perez@other.test).');
    expect(mailer.notices.map((n) => n.to)).not.toContain('ana@acme.test'); // the real Ana is another person
  });
});

// ---------------------------------------------------------------------------------------------
describe('what the signing page reads (GET /v1/key-registration)', () => {
  it('whose account, the org, the nonce, the expiry and the existing keys; no link, no answer', async () => {
    const old = Keypair.random();
    await devRegister('ana', old, 'in_app');
    const t = await ticketFor('ana@acme.test');
    const r = await app().inject({ method: 'GET', url: '/v1/key-registration', headers: { ...bearer(t), origin: SIGNER } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['access-control-allow-origin']).toBe(SIGNER);
    expect(r.json()).toEqual({
      displayName: 'Ana',
      email: 'ana@acme.test',
      orgName: 'Acme',
      personId: people.ana,
      network: 'testnet',
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
      expiresAt: new Date(START.getTime() + 15 * 60_000).toISOString(),
      existingKeys: [{ code: keyFingerprint(old.publicKey()), deviceClass: 'in_app', declared: false }],
      declaredHardwareAllowed: false,
    });
    expect((await info(await ticketFor('ana@acme.test'))).nonce).not.toBe((r.json() as Info).nonce);

    const missing = await app().inject({ method: 'GET', url: '/v1/key-registration' });
    expect(missing.statusCode).toBe(401);
    expect(errorCode(missing)).toBe('UNAUTHENTICATED');
    const bogus = await app().inject({ method: 'GET', url: '/v1/key-registration', headers: bearer('not-a-link') });
    expect(bogus.statusCode).toBe(401);
    expect(errorCode(bogus)).toBe('REGISTRATION_INVALID');
  });
});

// ---------------------------------------------------------------------------------------------
describe('registering a key (POST /v1/key-registration)', () => {
  it('a new key: 201; stored with how it was registered and what it signed; link used; a record in each org of the person', async () => {
    const t = await ticketFor('ana@acme.test');
    const k = Keypair.random();
    const i = await info(t);
    const r = await registerWith(t, k);
    expect(r.statusCode).toBe(201);
    // alertsEmailed: false, because this server's mailer only logs (ConsoleMailer, as with ALLOW_LOG_MAILER=1).
    expect(r.json()).toEqual({ status: 'registered', publicKey: k.publicKey(), code: keyFingerprint(k.publicKey()), deviceClass: 'external_wallet', declared: false, alertsEmailed: false });

    const message = keyRegistrationMessageV2({ network: 'testnet', person: people.ana!, key: k.publicKey(), device: 'external_wallet', nonce: i.nonce, expires: i.expiresAt });
    const row = (await keyRow(k))!;
    expect(row).toMatchObject({ person_id: people.ana, device_class: 'external_wallet', declared_hardware: false, registered_via: 'registration_link', message, signer_role: null });
    expect(new Date(row.created_at).toISOString()).toBe(START.toISOString());
    expect(sep53Verify(k.publicKey(), row.message!, row.proof!)).toBe(true);
    const used = await ticketRow(t);
    expect(used.used_at).not.toBeNull();
    expect(used.public_key).toBe(k.publicKey());

    for (const orgId of [orgs.acme!, orgs.beta!]) {
      const recs = await registered(orgId);
      expect(recs).toHaveLength(1);
      expect(recs[0]).toMatchObject({ subjectRef: `signing_key:${k.publicKey()}`, actor: `person:${people.ana}`, at: START.toISOString() });
      expect(recs[0]!.payload).toEqual({ publicKey: k.publicKey(), deviceClass: 'external_wallet', declared: false, signerRole: null, registeredVia: 'registration_link', method: 'freighter', message, proof: row.proof });
      expect(JSON.stringify(recs[0]!.payload)).not.toContain('@'); // no email in the log
      expect(verifyChain(await readChain(raw, orgId)).ok).toBe(true);
    }
    expect(await registered(orgs.gamma!)).toEqual([]);
  });

  it('the device class comes from the method, never from the request', async () => {
    const inApp = Keypair.random();
    expect((await registerWith(await ticketFor('ana@acme.test'), inApp, { method: 'in_app' })).json()).toMatchObject({ status: 'registered', deviceClass: 'in_app' });
    const pasted = Keypair.random();
    expect((await registerWith(await ticketFor('ana@acme.test'), pasted, { method: 'pasted' })).json()).toMatchObject({ status: 'registered', deviceClass: 'external_wallet' });
    // A body that names its own class or role: those fields are ignored.
    const t = await ticketFor('ana@acme.test');
    const sneaky = Keypair.random();
    const r = await post(t, { ...(await bodyFor(t, sneaky)), deviceClass: 'ledger', signerRole: 'cold_backup' });
    expect(r.statusCode).toBe(201);
    expect(await keyRow(sneaky)).toMatchObject({ device_class: 'external_wallet', signer_role: null, declared_hardware: false });
  });

  it('works once, for 15 minutes, and only while the console session that asked for it is live', async () => {
    const t = await ticketFor('ana@acme.test');
    expect((await registerWith(t, Keypair.random())).statusCode).toBe(201);
    const second = Keypair.random();
    const reuse = await post(t, { publicKey: second.publicKey(), method: 'freighter', proof: 'A'.repeat(88) });
    expect(reuse.statusCode).toBe(401);
    expect(errorCode(reuse)).toBe('REGISTRATION_INVALID');
    expect((await app().inject({ method: 'GET', url: '/v1/key-registration', headers: bearer(t) })).statusCode).toBe(401);

    // Expiry: a body prepared in time is refused once the 15 minutes are over.
    const late = await ticketFor('ana@acme.test');
    const k = Keypair.random();
    const body = await bodyFor(late, k);
    now = new Date(START.getTime() + 15 * 60_000 + 1000);
    const expired = await post(late, body);
    expect(expired.statusCode).toBe(401);
    expect(errorCode(expired)).toBe('REGISTRATION_INVALID');
    expect(await keyRow(k)).toBeUndefined();

    // Logout kills the links of that session only.
    now = new Date(START.getTime() + 20 * 60_000);
    const cookieA = await login('ana@acme.test');
    const tA = ((await mint(cookieA)).json() as { ticket: string }).ticket;
    const tB = ((await mint(await login('ana@acme.test'))).json() as { ticket: string }).ticket;
    const bodyA = await bodyFor(tA, Keypair.random());
    await app().inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie: cookieA, origin: CONSOLE } });
    expect(errorCode(await app().inject({ method: 'GET', url: '/v1/key-registration', headers: bearer(tA) }))).toBe('REGISTRATION_INVALID');
    expect(errorCode(await post(tA, bodyA))).toBe('REGISTRATION_INVALID');
    expect((await registerWith(tB, Keypair.random())).statusCode).toBe(201);
  });

  it('refuses a proof over a wrong nonce, person, key, device, network or expiry (BAD_PROOF); the link stays usable', async () => {
    const t = await ticketFor('ana@acme.test');
    const k = Keypair.random();
    const other = Keypair.random();
    const before = await auditCount();
    const wrong: Parameters<typeof bodyFor>[2][] = [
      { over: { nonce: 'f'.repeat(32) } },
      { over: { person: people.ben! } },
      { over: { key: other.publicKey() } },
      { signer: other },
      { method: 'freighter', device: 'in_app' },
      { method: 'in_app', device: 'external_wallet' },
      { method: 'freighter', device: 'hardware_other' },
      { over: { network: 'mainnet' } },
      { over: { expires: new Date(START.getTime() + 60 * 60_000).toISOString() } },
    ];
    for (const o of wrong) {
      const r = await registerWith(t, k, o);
      expect(r.statusCode, JSON.stringify(o)).toBe(400);
      expect(errorCode(r)).toBe('BAD_PROOF');
    }
    // The development (v1) message is not a production proof either.
    const v1 = await post(t, { publicKey: k.publicKey(), method: 'freighter', proof: sep53Sign(k, keyRegistrationMessage(people.ana!, k.publicKey())) });
    expect(errorCode(v1)).toBe('BAD_PROOF');
    expect(await keyRow(k)).toBeUndefined();
    expect((await ticketRow(t)).used_at).toBeNull();
    expect(await auditCount()).toBe(before);
    expect((await registerWith(t, k)).statusCode).toBe(201);
  });

  it("someone else's key: 409 KEY_TAKEN, nothing changes, the link stays unused; the same person again: 200", async () => {
    const k = Keypair.random();
    expect((await registerWith(await ticketFor('ben@acme.test'), k)).statusCode).toBe(201);
    const before = await auditCount();
    const t = await ticketFor('ana@acme.test');
    const taken = await registerWith(t, k);
    expect(taken.statusCode).toBe(409);
    expect(errorCode(taken)).toBe('KEY_TAKEN');
    expect((await keyRow(k))!.person_id).toBe(people.ben);
    expect(await ticketRow(t)).toEqual({ used_at: null, public_key: null });
    expect(await auditCount()).toBe(before);

    const mine = Keypair.random();
    expect((await registerWith(t, mine)).statusCode).toBe(201);
    const records = await auditCount();
    await ctx.kr.settled();
    const alerts = mailer.notices.length;
    const t2 = await ticketFor('ana@acme.test');
    const again = await registerWith(t2, mine, { method: 'pasted' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: 'already_registered', publicKey: mine.publicKey(), code: keyFingerprint(mine.publicKey()), deviceClass: 'external_wallet', declared: false, alertsEmailed: false });
    expect((await ticketRow(t2)).used_at).not.toBeNull();
    expect(await auditCount()).toBe(records);
    await ctx.kr.settled();
    expect(mailer.notices.length).toBe(alerts); // no alert: nothing new
  });

  it('refuses a secret key (S…) in any field, without echoing it; the link stays unused', async () => {
    const t = await ticketFor('ana@acme.test');
    const secret = Keypair.random().secret();
    const typo = `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
    for (const body of [
      { publicKey: secret, method: 'pasted', proof: 'A'.repeat(88) },
      { publicKey: typo, method: 'pasted', proof: 'A'.repeat(88) },
      { publicKey: ` ${secret} `, method: 'pasted', proof: 'A'.repeat(88) },
    ]) {
      const r = await post(t, body);
      expect(r.statusCode).toBe(400);
      expect(errorCode(r)).toBe('SECRET_KEY');
      expect(r.body).not.toContain(secret.slice(1, 20));
    }
    expect((await ticketRow(t)).used_at).toBeNull();
  });

  it('if an audit record cannot be written, neither the key nor the used link persist (one transaction)', async () => {
    const t = await ticketFor('ana@acme.test');
    const k = Keypair.random();
    const body = await bodyFor(t, k);
    failAuditFor = [orgs.acme!, orgs.beta!].sort()[1]!; // the second org: the first org's record was already written
    const r = await post(t, body);
    expect(r.statusCode).toBe(500);
    expect(await keyRow(k)).toBeUndefined();
    expect(await ticketRow(t)).toEqual({ used_at: null, public_key: null });
    expect(await registered(orgs.acme!)).toEqual([]);
    expect(await registered(orgs.beta!)).toEqual([]);
    await ctx.kr.settled();
    expect(mailer.notices).toEqual([]); // no alert for a key that was not stored
    failAuditFor = null;
    expect((await post(t, body)).statusCode).toBe(201);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ticket scope, both ways', () => {
  it('a registration link cannot read or sign a round, act as a session, or ask for another link', async () => {
    const roundId = await makeRound();
    const t = await ticketFor('ana@acme.test');
    const h = bearer(t);
    const expectations: [string, string, string, number][] = [
      ['GET', `/v1/rounds/${roundId}`, 'TICKET_INVALID', 401],
      ['POST', `/v1/rounds/${roundId}/signatures`, 'TICKET_INVALID', 401],
      ['POST', `/v1/rounds/${roundId}/reject`, 'TICKET_INVALID', 401],
      ['POST', `/v1/rounds/${roundId}/cancel`, 'TICKET_SCOPE', 403],
      ['GET', '/v1/me', 'TICKET_SCOPE', 403],
      ['GET', `/v1/orgs/${orgs.acme}/members`, 'TICKET_SCOPE', 403],
      ['POST', `/v1/orgs/${orgs.acme}/proposals`, 'TICKET_SCOPE', 403],
      ['GET', '/v1/vault-setup', 'SETUP_INVALID', 401],
      ['POST', `/v1/orgs/${orgs.acme}/key-registration/ticket`, 'TICKET_SCOPE', 403],
    ];
    for (const [method, url, code, status] of expectations) {
      const payload = url.endsWith('/signatures') ? { publicKey: Keypair.random().publicKey(), signature: 'A'.repeat(88) } : url.endsWith('/proposals') ? { walletId: crypto.randomUUID(), destination: Keypair.random().publicKey(), asset: { code: 'XLM' }, amount: '1' } : {};
      const r = await app().inject({ method: method as 'GET', url, headers: { ...h, 'idempotency-key': 'scope-test-1' }, ...(method === 'POST' ? { payload } : {}) });
      expect([r.statusCode, errorCode(r)], `${method} ${url}`).toEqual([status, code]);
    }
    expect((await raw.query('SELECT 1 FROM signatures')).rows).toEqual([]);
    expect((await info(t)).personId).toBe(people.ana); // and the link itself still works
  });

  it('a payment signing ticket cannot register a key', async () => {
    const roundId = await makeRound();
    const cookie = await login('ana@acme.test');
    const st = ((await app().inject({ method: 'POST', url: `/v1/rounds/${roundId}/ticket`, headers: { cookie, origin: CONSOLE } })).json() as { ticket: string }).ticket;
    const read = await app().inject({ method: 'GET', url: '/v1/key-registration', headers: bearer(st) });
    expect(read.statusCode).toBe(401);
    expect(errorCode(read)).toBe('REGISTRATION_INVALID');
    const k = Keypair.random();
    const r = await post(st, { publicKey: k.publicKey(), method: 'freighter', proof: sep53Sign(k, 'anything') });
    expect(r.statusCode).toBe(401);
    expect(errorCode(r)).toBe('REGISTRATION_INVALID');
    expect(await keyRow(k)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe('new-key alerts', () => {
  it('email the person and every owner and admin of their orgs, once each, with the key code and no link', async () => {
    const t = await ticketFor('ana@acme.test');
    const k = Keypair.random();
    expect((await registerWith(t, k)).statusCode).toBe(201);
    await ctx.kr.settled();
    const to = mailer.notices.map((n) => n.to).sort();
    expect(to).toEqual(['ana@acme.test', 'bo@beta.test', 'cy@acme.test', 'dee@acme.test', 'eve@beta.test', 'safe@acme.test']); // not Ben, Pam, Vic or Gus
    for (const n of mailer.notices) {
      expect(n.subject).toBe('Treasury Console: new signing key for Ana');
      expect(n.text).toContain('A new signing key was registered for Ana (ana@acme.test).');
      expect(n.text).toContain(`Key code: ${keyFingerprint(k.publicKey())}`);
      expect(n.text).toContain('Key type: Freighter or other wallet');
      expect(n.text).toContain('Time: 2026-11-01 12:00 UTC');
      // Always true, also for a key that already signs for a vault the org imported (review finding HON2-6).
      expect(n.text).toContain(
        "Registering a key changes nothing on the network. It lets this person sign, in Treasury Console, for any vault that lists this key as a signer, now or later. If you don't recognise this, contact your organisation's owners or admins before the key is added to any vault.",
      );
      expect(n.text).not.toContain('no power');
      // The registrant's own address is the only one in the text (recipients see it on the Team page).
      for (const banned of ['http', '@', t, k.publicKey(), 'StellarOS']) expect(n.text.replace('(ana@acme.test)', '') + n.subject).not.toContain(banned);
    }
    const textFor = (email: string) => mailer.notices.find((n) => n.to === email)!.text;
    expect(textFor('ana@acme.test')).toContain('Organisations: Acme, Beta');
    // Each admin learns only about the orgs they run, not the person's other orgs.
    expect(textFor('cy@acme.test')).toContain('Organisation: Acme\n');
    expect(textFor('cy@acme.test')).not.toContain('Beta');
    expect(textFor('bo@beta.test')).toContain('Organisation: Beta\n');
    expect(textFor('bo@beta.test')).not.toContain('Acme');
  });

  it('a failing mail provider does not fail the registration, and the log holds no address', async () => {
    await ctx.app.close();
    const failing: Mailer = {
      emails: true,
      sendLoginLink: (to, link) => mailer.sendLoginLink(to, link),
      sendNotice: async (to) => {
        throw new Error(`provider refused ${to}`);
      },
    };
    ctx = build({ alerts: failing });
    const r = await registerWith(await ticketFor('ana@acme.test'), Keypair.random());
    expect(r.statusCode).toBe(201);
    await ctx.kr.settled();
    expect(log).toHaveLength(6);
    for (const line of log) {
      expect(line).toMatch(/^new-key alert to person [0-9a-f-]{36} failed: provider refused \[address\]$/);
      expect(line).not.toContain('@');
    }
  });

  it('the answer says whether alert emails are being sent: only for a new key, with a mailer that emails (review finding HON2-4)', async () => {
    // The log mailer (ConsoleMailer, as with ALLOW_LOG_MAILER=1) prints the alerts and emails nothing.
    const logged = await registerWith(await ticketFor('ana@acme.test'), Keypair.random());
    expect(logged.statusCode).toBe(201);
    expect(logged.json()).toMatchObject({ status: 'registered', alertsEmailed: false });
    await ctx.kr.settled();
    expect(mailer.notices.length).toBeGreaterThan(0); // the alerts still reach the log
    // The console's Team page reads the same answer from GET /v1/me, so it does not promise an email (review finding HONESTY3-2).
    const me = async () => (await app().inject({ method: 'GET', url: '/v1/me', headers: { cookie: await login('ana@acme.test') } })).json() as { personId: string; keyAlertsEmailed: boolean };
    expect(await me()).toMatchObject({ personId: people.ana, keyAlertsEmailed: false });

    // A mailer that really emails (Resend in production).
    await ctx.app.close();
    const emailed: { to: string }[] = [];
    const real: Mailer = {
      emails: true,
      sendLoginLink: (to, link) => mailer.sendLoginLink(to, link),
      sendNotice: async (to) => {
        emailed.push({ to });
      },
    };
    ctx = build({ alerts: real });
    const k = Keypair.random();
    const fresh = await registerWith(await ticketFor('ben@acme.test'), k);
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json()).toMatchObject({ status: 'registered', alertsEmailed: true });
    expect(await me()).toMatchObject({ personId: people.ana, keyAlertsEmailed: true });
    await ctx.kr.settled();
    expect(emailed.map((e) => e.to).sort()).toEqual(['ben@acme.test', 'cy@acme.test', 'dee@acme.test', 'safe@acme.test']);
    // The same key again: nothing new, no alert, so no email either.
    const again = await registerWith(await ticketFor('ben@acme.test'), k);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'already_registered', alertsEmailed: false });
    await ctx.kr.settled();
    expect(emailed).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------------------------
describe('declared hardware (D1, PILOT_ALLOW_DECLARED_HARDWARE)', () => {
  it('switch off: refused (DECLARED_HARDWARE_OFF), nothing stored, the link stays usable', async () => {
    const t = await ticketFor('safe@acme.test');
    expect((await info(t)).declaredHardwareAllowed).toBe(false);
    const k = Keypair.random();
    const r = await registerWith(t, k, { declaredHardware: true });
    expect(r.statusCode).toBe(403);
    expect(errorCode(r)).toBe('DECLARED_HARDWARE_OFF');
    expect(await keyRow(k)).toBeUndefined();
    expect((await ticketRow(t)).used_at).toBeNull();
    expect((await registerWith(t, k, { declaredHardware: false })).json()).toMatchObject({ status: 'registered', deviceClass: 'external_wallet', declared: false });
  });

  it('switch on: a Freighter or pasted key may be declared hardware, never an in-app key; flagged in the record, the list and the alert', async () => {
    await ctx.app.close();
    ctx = build({ allowDeclaredHardware: true });
    const t = await ticketFor('safe@acme.test');
    expect((await info(t)).declaredHardwareAllowed).toBe(true);
    const inApp = await registerWith(t, Keypair.random(), { method: 'in_app', declaredHardware: true });
    expect(inApp.statusCode).toBe(400);
    expect(errorCode(inApp)).toBe('DECLARED_HARDWARE_IN_APP');
    // The proof must name the class the server derives: a declared key signed as an external wallet fails.
    const k = Keypair.random();
    expect(errorCode(await registerWith(t, k, { declaredHardware: true, device: 'external_wallet' }))).toBe('BAD_PROOF');

    const r = await registerWith(t, k, { method: 'pasted', declaredHardware: true });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ deviceClass: 'hardware_other', declared: true });
    expect(await keyRow(k)).toMatchObject({ device_class: 'hardware_other', declared_hardware: true });
    const [rec] = await registered(orgs.acme!);
    expect(rec!.payload).toMatchObject({ deviceClass: 'hardware_other', declared: true, declaredNote: 'hardware declared by the person, NOT verified', method: 'pasted' });
    expect((rec!.payload as { message: string }).message).toContain('\ndevice:hardware_other\n');
    const safe = (await ctx.svc.listMembers(orgs.acme!, people.cy!)).find((m) => m.personId === people.safe)!;
    expect(safe.keys).toEqual([{ publicKey: k.publicKey(), code: keyFingerprint(k.publicKey()), deviceClass: 'hardware_other', declared: true, registeredVia: 'registration_link', createdAt: START.toISOString() }]);
    await ctx.kr.settled();
    for (const n of mailer.notices) expect(n.text).toContain('Key type: declared hardware, NOT verified');
  });

  it('a declared cold backup counts as hardware (rule C5) only while the switch is on', async () => {
    await ctx.app.close();
    const on = (ctx = build({ allowDeclaredHardware: true }));
    const keys = { ana: Keypair.random(), ben: Keypair.random(), cy: Keypair.random(), dee: Keypair.random(), safe: Keypair.random() };
    for (const n of ['ana', 'ben', 'cy', 'dee'] as const) await devRegister(n, keys[n]);
    expect((await registerWith(await ticketFor('safe@acme.test'), keys.safe, { method: 'freighter', declaredHardware: true })).statusCode).toBe(201);
    const members: PlanMember[] = [
      { personId: people.ana!, publicKey: keys.ana.publicKey(), role: 'approver' },
      { personId: people.ben!, publicKey: keys.ben.publicKey(), role: 'approver' },
      { personId: people.cy!, publicKey: keys.cy.publicKey(), role: 'owner' },
      { personId: people.dee!, publicKey: keys.dee.publicKey(), role: 'admin' },
      { personId: people.safe!, publicKey: keys.safe.publicKey(), role: 'cold_backup' },
    ];

    // Switch on: the plan passes and the vault is created active with a clean checker report.
    const plan = await on.vs.plan(orgs.acme!, people.cy!, members);
    expect(plan.signers.find((s) => s.key === keys.safe.publicKey())).toMatchObject({ device: 'hardware_other', declared: true, displayName: 'Safe' });
    const setup = await on.vs.issueTicket(orgs.acme!, people.cy!, 'operating', members);
    const temp = Keypair.random();
    await on.vs.fund(setup.ticket, temp.publicKey());
    const tx = TransactionBuilder.fromXDR((await on.vs.build(setup.ticket)).txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    expect(await on.vs.submit(setup.ticket, tx.toXDR())).toMatchObject({ status: 'active' });
    // The Vaults page says that C5 passes only on Safe's word, and marks Safe's key (review finding H1).
    const listedOn = (await on.svc.listWallets(orgs.acme!, people.cy!))[0]!;
    expect(listedOn).toMatchObject({ status: 'active', importedStatus: 'active', findings: [], reliesOnDeclared: ['Safe'] });
    expect(listedOn.signers).toContainEqual({ key: keys.safe.publicKey(), weight: expect.any(Number), displayName: 'Safe', deviceClass: 'hardware_other', declared: true });
    expect(listedOn.signers).toContainEqual({ key: keys.ana.publicKey(), weight: expect.any(Number), displayName: 'Ana', deviceClass: 'ledger', declared: false });
    const payment = (by: KernelService) =>
      by.proposePayment({ orgId: orgs.acme!, actor: people.pam!, walletId: listedOn.walletId, idempotencyKey: crypto.randomUUID(), destination: Keypair.random().publicKey(), asset: { code: 'XLM' }, amount: '1' });
    const pending = await on.vs.issueTicket(orgs.acme!, people.cy!, 'reserve', members); // planned while on

    // Switch off, same database and chain: the same key is an external wallet to the checker.
    const off = build();
    try {
      // The vault created while the switch was on fails C5 now (review findings SEC-2, R1): the Vaults
      // page shows it read-only with the violation, and it takes no new payment. Nothing is written.
      const listedOff = (await off.svc.listWallets(orgs.acme!, people.cy!))[0]!;
      expect(listedOff).toMatchObject({ status: 'read_only', importedStatus: 'active', reliesOnDeclared: [] });
      expect(listedOff.findings).toContainEqual(expect.objectContaining({ rule: 'C5', severity: 'violation' }));
      await expect(payment(off.svc)).rejects.toMatchObject({ code: 'WALLET_NOT_ACTIVE', message: expect.stringContaining('C5') });
      expect((await raw.query<{ status: string }>('SELECT status FROM wallets WHERE id = $1', [listedOn.walletId])).rows[0]!.status).toBe('active');
      // Turned on again, the vault passes again (the refusal follows the switch).
      expect(await payment(on.svc)).toMatchObject({ state: 'SIGNING' });
      await expect(off.vs.plan(orgs.acme!, people.cy!, members)).rejects.toMatchObject({ code: 'PLAN_IMPOSSIBLE', message: expect.stringContaining('C5') });
      // The same vault, checked again (imported into another org of its owner): C5 violation, read-only.
      await off.svc.inviteMember({ orgId: orgs.beta!, actor: people.bo!, email: 'cy@acme.test', displayName: 'Cy', role: 'owner' });
      const again = await off.svc.importVault({ orgId: orgs.beta!, actor: people.cy!, address: temp.publicKey(), purpose: 'operating' });
      expect(again.status).toBe('read_only');
      expect(again.report.findings).toContainEqual(expect.objectContaining({ rule: 'C5', severity: 'violation' }));
      expect((await off.svc.listWallets(orgs.beta!, people.cy!))[0]).toMatchObject({ status: 'read_only', importedStatus: 'read_only' });
      // A setup planned while the switch was on is checked again when its transaction is built.
      await off.vs.fund(pending.ticket, Keypair.random().publicKey());
      await expect(off.vs.build(pending.ticket)).rejects.toMatchObject({ code: 'PLAN_INVALID', message: expect.stringContaining('cold-backup') });
    } finally {
      await off.app.close();
    }
  });

  it('the Vaults page names only the cold-backup holders whose declaration makes rule C5 pass (review findings COR2-2, BRO2-2, HON2-5)', async () => {
    await ctx.app.close();
    const on = (ctx = build({ allowDeclaredHardware: true }));
    const keys = { ana: Keypair.random(), ben: Keypair.random(), cy: Keypair.random(), dee: Keypair.random(), safe: Keypair.random() };
    for (const n of ['ana', 'cy', 'dee'] as const) await devRegister(n, keys[n]);
    // Ben (an approver) and Safe (the cold backup) both declare their wallet key as hardware.
    for (const n of ['ben', 'safe'] as const) expect((await registerWith(await ticketFor(`${n}@acme.test`), keys[n], { method: 'freighter', declaredHardware: true })).statusCode).toBe(201);
    const members: PlanMember[] = [
      { personId: people.ana!, publicKey: keys.ana.publicKey(), role: 'approver' },
      { personId: people.ben!, publicKey: keys.ben.publicKey(), role: 'approver' },
      { personId: people.cy!, publicKey: keys.cy.publicKey(), role: 'owner' },
      { personId: people.dee!, publicKey: keys.dee.publicKey(), role: 'admin' },
      { personId: people.safe!, publicKey: keys.safe.publicKey(), role: 'cold_backup' },
    ];
    const setup = await on.vs.issueTicket(orgs.acme!, people.cy!, 'operating', members);
    const temp = Keypair.random();
    await on.vs.fund(setup.ticket, temp.publicKey());
    const tx = TransactionBuilder.fromXDR((await on.vs.build(setup.ticket)).txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    expect(await on.vs.submit(setup.ticket, tx.toXDR())).toMatchObject({ status: 'active' });

    const [listed] = await on.svc.listWallets(orgs.acme!, people.cy!);
    expect(listed!.signers.filter((s) => s.declared).map((s) => s.displayName).sort()).toEqual(['Ben', 'Safe']); // both marked in red
    // C5 counts only cold-backup keys: Ben's declaration plays no part in it.
    expect(listed).toMatchObject({ status: 'active', findings: [], reliesOnDeclared: ['Safe'] });
  });
});

// ---------------------------------------------------------------------------------------------
describe('production configuration and the members list', () => {
  it('the production app has no POST /v1/signing-keys (D4); development auth keeps it', async () => {
    expect(app().hasRoute({ method: 'POST', url: '/v1/signing-keys' })).toBe(false);
    const cookie = await login('ana@acme.test');
    const k = Keypair.random();
    const r = await app().inject({ method: 'POST', url: '/v1/signing-keys', headers: { cookie, origin: CONSOLE }, payload: { publicKey: k.publicKey(), deviceClass: 'ledger', proof: sep53Sign(k, keyRegistrationMessage(people.ana!, k.publicKey())) } });
    expect(r.statusCode).toBe(404);
    expect(await keyRow(k)).toBeUndefined();
    const dev = build({ devAuth: true });
    try {
      expect(dev.app.hasRoute({ method: 'POST', url: '/v1/signing-keys' })).toBe(true);
    } finally {
      await dev.app.close();
    }
  });

  it('lists each key with its code, class, declared flag, how and when it was registered', async () => {
    const benKey = Keypair.random();
    await devRegister('ben', benKey);
    now = new Date(START.getTime() + 60_000);
    const anaKey = Keypair.random();
    await registerWith(await ticketFor('ana@acme.test'), anaKey, { method: 'in_app' });
    const members = await ctx.svc.listMembers(orgs.acme!, people.pam!);
    const ana = members.find((m) => m.personId === people.ana)!;
    const ben = members.find((m) => m.personId === people.ben)!;
    expect(ana.signingKeys).toEqual([anaKey.publicKey()]);
    expect(ana.keys).toEqual([{ publicKey: anaKey.publicKey(), code: keyFingerprint(anaKey.publicKey()), deviceClass: 'in_app', declared: false, registeredVia: 'registration_link', createdAt: now.toISOString() }]);
    expect(ben.keys).toEqual([{ publicKey: benKey.publicKey(), code: keyFingerprint(benKey.publicKey()), deviceClass: 'ledger', declared: false, registeredVia: 'development', createdAt: START.toISOString() }]);
    expect(members.find((m) => m.personId === people.pam)).toMatchObject({ signingKeys: [], keys: [] });
  });

  it('member.added records the keys the person already has, so an org they join later knows them', async () => {
    const k = Keypair.random();
    await registerWith(await ticketFor('ana@acme.test'), k);
    await ctx.svc.inviteMember({ orgId: orgs.gamma!, actor: people.gus!, email: 'ana@acme.test', displayName: 'Ana', role: 'approver' });
    const added = (await readChain(raw, orgs.gamma!)).filter((r) => r.eventType === 'member.added');
    expect(added.at(-1)!.payload).toEqual({ role: 'approver', existingKeys: [{ publicKey: k.publicKey(), deviceClass: 'external_wallet', declared: false }] });
    expect(verifyChain(await readChain(raw, orgs.gamma!)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('a role change after the link was issued (review finding R3)', () => {
  it('a person demoted to viewer, or removed, cannot use a link issued before', async () => {
    const t = await ticketFor('ana@acme.test');
    const k = Keypair.random();
    const body = await bodyFor(t, k);
    const getLink = () => app().inject({ method: 'GET', url: '/v1/key-registration', headers: bearer(t) });

    await raw.query("UPDATE memberships SET role = 'viewer' WHERE org_id = $1 AND person_id = $2", [orgs.acme, people.ana]);
    for (const r of [await getLink(), await post(t, body)]) {
      expect(r.statusCode).toBe(403);
      expect(errorCode(r)).toBe('FORBIDDEN');
    }
    expect(await keyRow(k)).toBeUndefined();
    expect((await ticketRow(t)).used_at).toBeNull();

    await raw.query('DELETE FROM memberships WHERE org_id = $1 AND person_id = $2', [orgs.acme, people.ana]);
    for (const r of [await getLink(), await post(t, body)]) {
      expect(r.statusCode).toBe(403);
      expect(errorCode(r)).toBe('NOT_A_MEMBER');
    }
    expect(await keyRow(k)).toBeUndefined();
    expect((await ticketRow(t)).used_at).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
describe('a registration and an invite of the same person (review finding R2)', () => {
  const statement = (sql: string[], test: (q: string) => boolean) => sql.findIndex(test);

  it('every registration path takes the person lock before it reads the person\'s orgs', async () => {
    const t = await ticketFor('ana@acme.test');
    const body = await bodyFor(t, Keypair.random());
    for (const run of [() => post(t, body), () => devRegister('ben', Keypair.random())]) {
      sqlLog = [];
      await run();
      const lock = statement(sqlLog, (q) => q === 'SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE');
      const orgsRead = statement(sqlLog, (q) => q.startsWith('SELECT org_id FROM memberships WHERE person_id = $1'));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(lock).toBeLessThan(orgsRead);
    }
    sqlLog = null;
  });

  it('an invite of an existing person takes the same lock before adding the membership and reading the keys', async () => {
    sqlLog = [];
    await ctx.svc.inviteMember({ orgId: orgs.gamma!, actor: people.gus!, email: 'ana@acme.test', displayName: 'Ana', role: 'approver' });
    const lock = statement(sqlLog, (q) => q === 'SELECT id FROM persons WHERE lower(email) = $1 FOR NO KEY UPDATE');
    const insert = statement(sqlLog, (q) => q.startsWith('INSERT INTO memberships'));
    const keysRead = statement(sqlLog, (q) => q.startsWith('SELECT public_key, device_class, declared_hardware FROM signing_keys WHERE person_id = $1'));
    sqlLog = null;
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(insert);
    expect(insert).toBeLessThan(keysRead);
  });
});

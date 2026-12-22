/**
 * Signing tickets (ADR 019): the console hands the signing origin a short-lived ticket for one round.
 * Bound to the issuing session, limited to roles that can sign, and good for one write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { AuthService, ConsoleMailer } from '../src/auth.js';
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
  const org = await svc.bootstrapOrg({
    name: 'Acme',
    members: [
      { displayName: 'Ana', role: 'approver', email: 'Ana@Example.com' },
      { displayName: 'Pam', role: 'preparer', email: 'pam@example.com' },
      { displayName: 'Vic', role: 'viewer', email: 'vic@example.com' },
    ],
  });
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

/** Minimal real rows so a signing ticket can reference an existing round. */
async function makeRound(id: string): Promise<string> {
  const orgId = (await db.query<{ org_id: string }>('SELECT org_id FROM memberships WHERE person_id = $1', [ana])).rows[0]!.org_id;
  const walletId = crypto.randomUUID();
  const proposalId = crypto.randomUUID();
  await db.query(`INSERT INTO wallets (id, org_id, kind, purpose, address, status, observed, checker_report) VALUES ($1, $2, 'vault_g', 'operating', $3, 'active', '{}', '{}')`, [walletId, orgId, Keypair.random().publicKey()]);
  await db.query(`INSERT INTO proposals (id, org_id, wallet_id, intent_type, origin, created_by, idempotency_key, state) VALUES ($1, $2, $3, 'Payment', 'api', $4, $5, 'SIGNING')`, [proposalId, orgId, walletId, ana, proposalId]);
  await db.query(`INSERT INTO proposal_revisions (proposal_id, rev, intent, explanation, explanation_hash, explain_context) VALUES ($1, 1, '{}', '{}', 'eh', '{}')`, [proposalId]);
  await db.query(`INSERT INTO signing_rounds (id, proposal_id, rev, tx_xdr, tx_hash, slot, seq, min_seq, required, max_time, state) VALUES ($1, $2, 1, 'x', 'h', 1, 2, 1, 'medium', '2030-01-01T00:00:00Z', 'open')`, [id, proposalId]);
  return id;
}

const ROUND_A = '11111111-1111-1111-1111-111111111111';
const ROUND_B = '22222222-2222-2222-2222-222222222222';
const bearer = (ticket: string) => ({ authorization: `Bearer ${ticket}` });
/** The console's hand-off: a ticket for `roundId`, issued to whoever `cookie` belongs to. */
const mint = (cookie: string, roundId: string) => app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/ticket`, headers: { cookie, origin: CONSOLE } });
const reject = (ticket: string, roundId = ROUND_A) => app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/reject`, headers: bearer(ticket), payload: {} });

describe('signing tickets', () => {
  it('only work on their own round, and only for the round endpoints', async () => {
    const roundA = await makeRound(ROUND_A);
    const roundB = await makeRound(ROUND_B);
    const { ticket } = await auth.issueSigningTicket(ana, roundA, null);
    await expect(auth.resolveTicket(ticket, roundA)).resolves.toBe(ana);
    await expect(auth.resolveTicket(ticket, roundB)).rejects.toMatchObject({ code: 'TICKET_INVALID' });

    const other = await app.inject({ method: 'GET', url: `/v1/rounds/${roundB}`, headers: bearer(ticket) });
    expect(other.json().error.code).toBe('TICKET_INVALID');
    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(ticket) });
    expect(me.json().error.code).toBe('TICKET_SCOPE');
    // A write on another round does not use the ticket up.
    expect((await reject(ticket, roundB)).json().error.code).toBe('TICKET_INVALID');
    expect((await reject(ticket)).statusCode).toBe(200);
  });

  it('expire after 15 minutes', async () => {
    const roundA = await makeRound(ROUND_A);
    const { ticket } = await auth.issueSigningTicket(ana, roundA, null);
    now = new Date(now.getTime() + 16 * 60_000);
    await expect(auth.resolveTicket(ticket, roundA)).rejects.toMatchObject({ code: 'TICKET_INVALID' });
    expect((await reject(ticket)).json().error.code).toBe('TICKET_INVALID');
  });

  it('cannot be minted without a console session', async () => {
    const r = await app.inject({ method: 'POST', url: `/v1/rounds/${ROUND_A}/ticket`, headers: { origin: CONSOLE } });
    expect(r.statusCode).toBe(401);
  });

  it('are minted only for owners, admins and approvers; preparers and viewers get 403', async () => {
    await makeRound(ROUND_A);
    const ok = await mint(await login('ana@example.com'), ROUND_A);
    expect(ok.statusCode).toBe(200);
    for (const email of ['pam@example.com', 'vic@example.com']) {
      const r = await mint(await login(email), ROUND_A);
      expect(r.statusCode).toBe(403);
      expect(r.json().error.code).toBe('FORBIDDEN');
    }
    const rows = await db.query<{ person_id: string }>('SELECT person_id FROM signing_tickets');
    expect(rows.rows.map((t) => t.person_id)).toEqual([ana]); // nothing was issued to Pam or Vic
  });

  it('die when the session that issued them logs out', async () => {
    await makeRound(ROUND_A);
    const cookie = await login();
    const { ticket } = (await mint(cookie, ROUND_A)).json() as { ticket: string };
    expect((await app.inject({ method: 'GET', url: `/v1/rounds/${ROUND_A}`, headers: bearer(ticket) })).statusCode).toBe(200);

    // Another session of the same person is not affected by this logout, and vice versa.
    const other = (await mint(await login(), ROUND_A)).json() as { ticket: string };
    await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie, origin: CONSOLE } });
    const read = await app.inject({ method: 'GET', url: `/v1/rounds/${ROUND_A}`, headers: bearer(ticket) });
    expect(read.statusCode).toBe(401);
    expect(read.json().error.code).toBe('TICKET_INVALID');
    expect((await reject(ticket)).json().error.code).toBe('TICKET_INVALID');
    expect((await app.inject({ method: 'GET', url: `/v1/rounds/${ROUND_A}`, headers: bearer(other.ticket) })).statusCode).toBe(200);
  });

  it('die when the session that issued them expires, even inside their 15 minutes', async () => {
    await makeRound(ROUND_A);
    const cookie = await login();
    now = new Date(now.getTime() + 12 * 3600_000 - 5 * 60_000); // 5 minutes of session left
    const { ticket } = (await mint(cookie, ROUND_A)).json() as { ticket: string };
    await expect(auth.resolveTicket(ticket, ROUND_A)).resolves.toBe(ana);
    now = new Date(now.getTime() + 6 * 60_000);
    await expect(auth.resolveTicket(ticket, ROUND_A)).rejects.toMatchObject({ code: 'TICKET_INVALID' });
    expect((await reject(ticket)).json().error.code).toBe('TICKET_INVALID');
  });

  it('allow one write; reads keep working until they expire', async () => {
    await makeRound(ROUND_A);
    const { ticket } = (await mint(await login(), ROUND_A)).json() as { ticket: string };
    const first = await reject(ticket);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ state: 'rejected' });
    const used = (await db.query<{ used_at: Date | null }>('SELECT used_at FROM signing_tickets')).rows[0]!;
    expect(used.used_at).not.toBeNull();

    // The signing page re-reads the round to show the result.
    const read = await app.inject({ method: 'GET', url: `/v1/rounds/${ROUND_A}`, headers: bearer(ticket) });
    expect(read.statusCode).toBe(200);
    expect(read.json().state).toBe('rejected');

    for (const again of [
      await reject(ticket),
      await app.inject({ method: 'POST', url: `/v1/rounds/${ROUND_A}/signatures`, headers: bearer(ticket), payload: { publicKey: Keypair.random().publicKey(), signature: 'A'.repeat(88) } }),
    ]) {
      expect(again.statusCode).toBe(401);
      expect(again.json().error.code).toBe('TICKET_INVALID');
    }
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await app.inject({ method: 'GET', url: `/v1/rounds/${ROUND_A}`, headers: bearer(ticket) })).statusCode).toBe(401);
  });

  it('are not used up by a write the service refuses', async () => {
    await makeRound(ROUND_A);
    const { ticket } = (await mint(await login(), ROUND_A)).json() as { ticket: string };
    // A key Ana never registered: refused before anything is written.
    const refused = await app.inject({ method: 'POST', url: `/v1/rounds/${ROUND_A}/signatures`, headers: bearer(ticket), payload: { publicKey: Keypair.random().publicKey(), signature: 'A'.repeat(88) } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('KEY_NOT_YOURS');
    expect((await db.query<{ used_at: Date | null }>('SELECT used_at FROM signing_tickets')).rows[0]!.used_at).toBeNull();
    expect((await reject(ticket)).statusCode).toBe(200);
  });

  it('stay used when the write fails unexpectedly (it may have happened)', async () => {
    await makeRound(ROUND_A);
    const { ticket } = await auth.issueSigningTicket(ana, ROUND_A, null);
    await expect(auth.writeWithTicket(ticket, ROUND_A, async () => { throw new Error('database went away'); })).rejects.toThrow('database went away');
    await expect(auth.writeWithTicket(ticket, ROUND_A, async () => 'second')).rejects.toMatchObject({ code: 'TICKET_INVALID' });
  });

  it('let only one of two parallel writes through', async () => {
    await makeRound(ROUND_A);
    const { ticket } = await auth.issueSigningTicket(ana, ROUND_A, null);
    // The first write holds the ticket while it runs; the second is refused without waiting for it.
    let finish!: () => void;
    const first = auth.writeWithTicket(ticket, ROUND_A, (personId) => new Promise<string>((resolve) => (finish = () => resolve(personId))));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await expect(auth.writeWithTicket(ticket, ROUND_A, async () => 'second')).rejects.toMatchObject({ code: 'TICKET_INVALID' });
    finish();
    await expect(first).resolves.toBe(ana);

    // Over HTTP: two rejections sent at once, exactly one succeeds.
    const roundB = await makeRound(ROUND_B);
    const { ticket: t2 } = await auth.issueSigningTicket(ana, roundB, null);
    const codes = (await Promise.all([reject(t2, roundB), reject(t2, roundB)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 401]);
  });
});

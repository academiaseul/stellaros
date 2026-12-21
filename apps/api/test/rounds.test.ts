/**
 * Signing-round robustness (pilot PR 1, S3–S5): submissions whose outcome is unknown, the worker's
 * sweep, cancelling a round, and guarded transitions. FakeChainAccess plays the network; the
 * kernel's clock is moved by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { ChainError, FakeChainAccess, QuorumChainAccess, type ChainAccess, type SubmitOutcome } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { AuthService, ConsoleMailer } from '../src/auth.js';
import { KernelService, type Role } from '../src/service.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const keys = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };
const payee = kp(8);
const T0 = new Date('2026-10-10T12:00:00.000Z');
const TTL_S = 3600; // rounds valid for one hour in these tests
const MIN = 60_000;

let now: Date;
let db: Db;
let chain: FakeChainAccess;
let svc: KernelService;
let orgId: string;
let walletId: string;
const people: Record<string, string> = {};
const later = (ms: number) => (now = new Date(now.getTime() + ms));

beforeEach(async () => {
  now = new Date(T0);
  db = await createPgliteDb();
  await migrate(db);
  chain = new FakeChainAccess('testnet');
  svc = new KernelService({ db, chain, now: () => now, roundTtlSeconds: TTL_S });
  const roles: [string, Role][] = [['ana', 'approver'], ['ben', 'approver'], ['cy', 'owner'], ['dee', 'admin'], ['pam', 'preparer'], ['vic', 'viewer'], ['safe', 'admin']];
  const org = await svc.bootstrapOrg({ name: 'Acme', members: roles.map(([displayName, role]) => ({ displayName, role, email: `${displayName}@example.com` })) });
  orgId = org.orgId;
  for (const m of org.members) people[m.displayName] = m.personId;
  const device = { ana: 'in_app', ben: 'ledger', cy: 'ledger', dee: 'ledger', safe: 'hardware_other' } as const;
  for (const [name, k] of Object.entries(keys))
    await svc.registerSigningKey({
      personId: people[name]!,
      publicKey: k.publicKey(),
      deviceClass: device[name as keyof typeof device],
      ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
      proof: sep53Sign(k, keyRegistrationMessage(people[name]!, k.publicKey())),
    });
  chain.addAccount({
    address: vault.publicKey(),
    sequence: 5000n,
    balanceStroops: 1_000_000_000n,
    masterWeight: 0,
    thresholds: { low: 4, medium: 4, high: 8 },
    signers: [
      { key: keys.ana.publicKey(), weight: 2, kind: 'ed25519' },
      { key: keys.ben.publicKey(), weight: 2, kind: 'ed25519' },
      { key: keys.cy.publicKey(), weight: 3, kind: 'ed25519' },
      { key: keys.dee.publicKey(), weight: 3, kind: 'ed25519' },
      { key: keys.safe.publicKey(), weight: 3, kind: 'ed25519' },
    ],
  });
  chain.addAccount({ address: payee.publicKey(), sequence: 1n, balanceStroops: 0n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
  walletId = (await svc.importVault({ orgId, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' })).walletId;
});
afterEach(() => vi.restoreAllMocks());

async function propose(idem = 'pay-1') {
  const p = await svc.proposePayment({ orgId, actor: people.pam!, walletId, idempotencyKey: idem, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '12.5' });
  const round = await svc.getRound(people.ana!, p.roundId!);
  return { proposalId: p.proposalId, roundId: p.roundId!, txXdr: round.txXdr };
}
const signature = (who: 'ana' | 'ben' | 'cy', p: { txXdr: string }) => (TransactionBuilder.fromXDR(p.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(keys[who]);
const sign = (who: 'ana' | 'ben' | 'cy', p: { roundId: string; txXdr: string }, service = svc) =>
  service.addSignature({ actor: people[who]!, roundId: p.roundId, publicKey: keys[who].publicKey(), signature: signature(who, p) });
const roundState = async (id: string) => (await db.query<{ state: string }>('SELECT state FROM signing_rounds WHERE id = $1', [id])).rows[0]!.state;
const proposalState = async (id: string) => (await svc.getProposal(orgId, people.cy!, id)).state;
const submissions = async (roundId: string) => (await db.query<{ status: string; code: string | null }>('SELECT status, code FROM submissions WHERE round_id = $1 ORDER BY created_at', [roundId])).rows;
const trail = () => svc.auditTrail(orgId, people.cy!);
const count = async (eventType: string) => (await trail()).records.filter((r) => r.eventType === eventType).length;
const payeeBalance = async () => (await chain.getAccount(payee.publicKey()))!.balanceStroops;
/** The real fake-chain submit, for spies that wrap it. */
const realSubmit = (tx: Transaction | FeeBumpTransaction) => FakeChainAccess.prototype.submit.call(chain, tx);
const providersDown = () => new ChainError('PROVIDER_UNAVAILABLE', 'no provider accepted the submission (https://rpc.example/?key=secret)');

describe('submissions with an unknown outcome (S3)', () => {
  it('submit throws before reaching the network: submitted with an unknown outcome, then expired only once the time limit has passed with the sequence unused', async () => {
    vi.spyOn(chain, 'submit').mockRejectedValueOnce(providersDown());
    const p = await propose();
    await sign('ana', p);
    const res = await sign('ben', p);
    expect(res).toMatchObject({ state: 'submitted', submission: { state: 'submitted', outcome: 'unknown' } });
    expect(await roundState(p.roundId)).toBe('submitted');
    expect(await proposalState(p.proposalId)).toBe('SUBMITTED');
    // The attempt, the move and the audit record committed together; only the error code is kept.
    expect(await submissions(p.roundId)).toEqual([{ status: 'unknown', code: 'PROVIDER_UNAVAILABLE' }]);
    const submitted = (await trail()).records.find((r) => r.eventType === 'round.submitted')!;
    expect(submitted.payload).toMatchObject({ outcome: 'unknown', error: 'PROVIDER_UNAVAILABLE', proposalState: 'SUBMITTED' });
    expect(JSON.stringify(submitted.payload)).not.toContain('secret');

    // While the time limit allows, the transaction could still land: keep waiting.
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'submitted' });
    later(TTL_S * 1000 + 1 * MIN); // past max_time, but inside the safety margin
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'submitted' });
    later(5 * MIN);
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'expired' });
    expect(await roundState(p.roundId)).toBe('expired');
    expect(await proposalState(p.proposalId)).toBe('EXPIRED');
    expect(await submissions(p.roundId)).toEqual([{ status: 'not_applied', code: 'TIME_LIMIT_PASSED' }]);
    const expired = (await trail()).records.find((r) => r.eventType === 'round.expired')!;
    expect(expired.payload).toMatchObject({ proposalState: 'EXPIRED', seq: '5001', chainSeq: '5000' });
    expect(await payeeBalance()).toBe(0n);
    expect((await trail()).verification).toMatchObject({ ok: true });
  });

  it('submit throws after the transaction reached the network: the worker finds it by hash and confirms it', async () => {
    vi.spyOn(chain, 'submit').mockImplementationOnce(async (tx) => {
      await realSubmit(tx); // applied on the ledger, but the answer is lost
      throw providersDown();
    });
    const p = await propose();
    await sign('ana', p);
    expect(await sign('ben', p)).toMatchObject({ state: 'submitted', submission: { outcome: 'unknown' } });
    expect(await svc.confirmPending()).toEqual({ checked: 1, finished: 1 });
    expect(await proposalState(p.proposalId)).toBe('CONFIRMED');
    expect(await submissions(p.roundId)).toEqual([{ status: 'success', code: null }]);
    expect(await payeeBalance()).toBe(125_000_000n);
    const events = (await trail()).records.map((r) => r.eventType);
    expect(events.slice(-3)).toEqual(['round.submitted', 'transaction.confirmed', 'vault.observed_refreshed']);
  });

  it('a hash the network never reports, with the sequence used by another transaction, ends stale, and only after the time limit', async () => {
    vi.spyOn(chain, 'submit').mockRejectedValueOnce(providersDown());
    const p = await propose();
    await sign('ana', p);
    await sign('ben', p);
    chain.accounts.get(vault.publicKey())!.sequence = 5001n; // something else used sequence 5001
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'submitted' }); // never decided early
    later(TTL_S * 1000 + 6 * MIN);
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'stale' });
    expect(await proposalState(p.proposalId)).toBe('STALE');
    expect(await submissions(p.roundId)).toEqual([{ status: 'not_found', code: 'SEQUENCE_USED_ELSEWHERE' }]);
    const stale = (await trail()).records.find((r) => r.eventType === 'round.stale')!;
    expect(stale.payload).toMatchObject({ proposalState: 'STALE', seq: '5001', chainSeq: '5001' });
    // The vault's new sequence is recorded with its own audit record.
    const refreshed = (await trail()).records.at(-1)!;
    expect(refreshed).toMatchObject({ eventType: 'vault.observed_refreshed', payload: { sequence: '5001', signersChanged: false } });
  });

  it('a round left in threshold_met by an interrupted submission is recovered by the sweep and resolved by hash; the late answer writes nothing', async () => {
    let release: (() => Promise<void>) | undefined;
    vi.spyOn(chain, 'submit').mockImplementationOnce(
      (tx) => new Promise<SubmitOutcome>((resolve) => (release = async () => resolve(await realSubmit(tx)))), // stalls, like a process that stopped
    );
    const p = await propose();
    await sign('ana', p);
    const stalled = sign('ben', p);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await roundState(p.roundId)).toBe('threshold_met');
    expect(await proposalState(p.proposalId)).toBe('READY_TO_SUBMIT');
    // The signed envelope was stored with the threshold_met move, before the network was called.
    expect((await db.query<{ signed_xdr: string | null }>('SELECT signed_xdr FROM signing_rounds WHERE id = $1', [p.roundId])).rows[0]!.signed_xdr).toBeTruthy();

    later(1 * MIN);
    expect(await svc.sweep()).toEqual({ expired: 0, recovered: 0 }); // inside the grace period
    later(2 * MIN);
    expect(await svc.sweep()).toEqual({ expired: 0, recovered: 1 });
    expect(await roundState(p.roundId)).toBe('submitted');
    expect(await proposalState(p.proposalId)).toBe('SUBMITTED');
    expect(await submissions(p.roundId)).toEqual([{ status: 'unknown', code: 'INTERRUPTED' }]);
    expect(await svc.sweep()).toEqual({ expired: 0, recovered: 0 });

    await release!(); // the stalled submission finally lands
    expect((await stalled).state).toBe('submitted');
    expect(await count('round.submitted')).toBe(1); // the late answer lost the guarded update
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'confirmed' });
    expect(await proposalState(p.proposalId)).toBe('CONFIRMED');
    expect((await trail()).verification).toMatchObject({ ok: true });
  });

  it('a rejected submission records its row, the round and the proposal in one step', async () => {
    vi.spyOn(chain, 'submit').mockImplementationOnce(async (tx) => ({ status: 'rejected', hash: Buffer.from(tx.hash()).toString('hex'), code: 'txInsufficientFee' }));
    const p = await propose();
    await sign('ana', p);
    expect(await sign('ben', p)).toMatchObject({ state: 'failed', submission: { code: 'txInsufficientFee' } });
    expect(await proposalState(p.proposalId)).toBe('FAILED_ONCHAIN');
    expect(await submissions(p.roundId)).toEqual([{ status: 'rejected', code: 'txInsufficientFee' }]);
    const last = (await trail()).records.at(-1)!;
    expect(last).toMatchObject({ eventType: 'round.failed', payload: { proposalState: 'FAILED_ONCHAIN', code: 'txInsufficientFee' } });
  });
  it('a refusal from one provider while another failed is not final: the payment that landed is confirmed, never paid twice', async () => {
    for (const [i, code] of ['txBadSeq', 'txInsufficientFee'].entries()) {
      // Provider A relays the transaction, which applies, but its answer is lost. Provider B answers
      // later with a refusal: txBadSeq once ours has applied, or a fee refusal of its own.
      let applied!: () => void;
      const landed = new Promise<void>((r) => (applied = r));
      const a: ChainAccess = { network: 'testnet', getAccount: (x) => chain.getAccount(x), getOutcome: (h) => chain.getOutcome(h), submit: async (tx) => {
        await realSubmit(tx);
        applied();
        throw new Error('socket hang up');
      } };
      const b: ChainAccess = { network: 'testnet', getAccount: (x) => chain.getAccount(x), getOutcome: (h) => chain.getOutcome(h), submit: async (tx) => {
        await landed;
        return { status: 'rejected', hash: Buffer.from(tx.hash()).toString('hex'), code };
      } };
      const quorum = new KernelService({ db, chain: new QuorumChainAccess([a, b], { retryDelayMs: 1 }), now: () => now, roundTtlSeconds: TTL_S });
      const p = await propose(`pay-${code}`);
      await sign('ana', p, quorum);
      expect(await sign('ben', p, quorum)).toMatchObject({ state: 'submitted', submission: { outcome: 'unknown' } });
      expect(await submissions(p.roundId)).toEqual([{ status: 'unknown', code: 'PROVIDER_UNAVAILABLE' }]);
      expect(await svc.confirmPending()).toEqual({ checked: 1, finished: 1 });
      expect(await proposalState(p.proposalId)).toBe('CONFIRMED');
      expect(await payeeBalance()).toBe(125_000_000n * BigInt(i + 1)); // paid once per proposal
    }
    expect(await count('round.failed')).toBe(0);
    expect(await count('round.stale')).toBe(0);
  });

  it('a txBadSeq right after our own fresh read is treated as unknown and resolved by hash', async () => {
    vi.spyOn(chain, 'submit').mockImplementationOnce(async (tx) => {
      await realSubmit(tx); // applied through another path; this answer only sees the used sequence
      return { status: 'rejected', hash: Buffer.from(tx.hash()).toString('hex'), code: 'txBadSeq' };
    });
    const p = await propose();
    await sign('ana', p);
    expect(await sign('ben', p)).toMatchObject({ state: 'submitted', submission: { state: 'submitted', outcome: 'unknown' } });
    expect(await submissions(p.roundId)).toEqual([{ status: 'unknown', code: 'txBadSeq' }]);
    expect(await svc.confirmRound(p.roundId)).toEqual({ state: 'confirmed' });
    expect(await payeeBalance()).toBe(125_000_000n);
  });

  it('a late refusal after the sweep recovered the round answers the stored state and changes nothing', async () => {
    let answer: (() => void) | undefined;
    vi.spyOn(chain, 'submit').mockImplementationOnce((tx) => new Promise<SubmitOutcome>((resolve) => (answer = () => resolve({ status: 'rejected', hash: Buffer.from(tx.hash()).toString('hex'), code: 'txInsufficientFee' }))));
    const p = await propose();
    await sign('ana', p);
    const stalled = sign('ben', p);
    await vi.waitFor(() => expect(answer).toBeDefined());
    later(3 * MIN);
    expect(await svc.sweep()).toEqual({ expired: 0, recovered: 1 });
    answer!(); // the stalled submission finally answers: refused
    const res = await stalled;
    // The signer is told what the database holds, not what the late answer said.
    expect(res.state).toBe(await roundState(p.roundId));
    expect(res).toMatchObject({ state: 'submitted', submission: { state: 'submitted' } });
    expect(await proposalState(p.proposalId)).toBe('SUBMITTED');
    expect(await submissions(p.roundId)).toEqual([{ status: 'unknown', code: 'INTERRUPTED' }]);
    expect(await count('round.failed')).toBe(0);
  });

  it('a vault that vanished before submission: the signature stays stored, nothing is refused, the round stays open', async () => {
    const p = await propose();
    await sign('ana', p);
    chain.accounts.delete(vault.publicKey()); // merged away, or a testnet reset
    expect(await sign('ben', p)).toMatchObject({ state: 'open', submission: { state: 'open', reason: expect.stringContaining('no longer exists') } });
    expect(await roundState(p.roundId)).toBe('open');
    expect(await count('signature.added')).toBe(2);
    expect(await submissions(p.roundId)).toEqual([]);
  });

  it('the worker polls the least recently checked rounds first, so undecided rounds cannot starve a newer one', async () => {
    // Two rounds whose submission never reached the network stay submitted until their time limit.
    for (const idem of ['stuck-1', 'stuck-2']) {
      vi.spyOn(chain, 'submit').mockRejectedValueOnce(providersDown());
      later(1_000); // a different time limit, so a different transaction (and hash) for the same sequence
      const p = await propose(idem);
      await sign('ana', p);
      await sign('ben', p);
    }
    later(1_000);
    const p = await propose('lands'); // a submitted round frees the lane
    await sign('ana', p);
    expect(await sign('ben', p)).toMatchObject({ state: 'submitted' });
    // Two rounds per pass: the first pass takes the two older ones, the next the newer one.
    expect(await svc.confirmPending(2)).toEqual({ checked: 2, finished: 0 });
    expect(await roundState(p.roundId)).toBe('submitted');
    expect((await svc.confirmPending(2)).finished).toBe(1);
    expect(await roundState(p.roundId)).toBe('confirmed');
    expect(await payeeBalance()).toBe(125_000_000n);
  });
});

describe('guarded transitions', () => {
  it('a transition from a state the round has already left writes nothing', async () => {
    const p = await propose();
    // Two movers holding the same snapshot of the round (two workers, or a worker and a request).
    const snapshot = { id: p.roundId, proposal_id: p.proposalId, org_id: orgId };
    const move = { from: 'open', to: 'expired', events: [{ type: 'ROUND_EXPIRED' }], actor: 'system:test', payload: {} } as const;
    const transition = svc['transitionRound'].bind(svc);
    expect(await transition(snapshot, { ...move, events: [...move.events] })).toBe(true);
    expect(await transition(snapshot, { ...move, events: [...move.events] })).toBe(false);
    expect(await transition(snapshot, { ...move, to: 'cancelled', events: [{ type: 'CANCELLED', by: 'x' }] })).toBe(false);
    expect(await count('round.expired')).toBe(1);
    expect(await count('round.cancelled')).toBe(0);
    expect(await proposalState(p.proposalId)).toBe('EXPIRED');
  });

  it('a reject and a cancel racing on one round: exactly one wins, with one audit record', async () => {
    const p = await propose();
    const results = await Promise.allSettled([svc.rejectRound({ actor: people.ben!, roundId: p.roundId }), svc.cancelRound({ actor: people.cy!, roundId: p.roundId })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'ROUND_NOT_OPEN' } });
    expect((await count('round.rejected')) + (await count('round.cancelled'))).toBe(1);
    expect(['REJECTED', 'CANCELLED']).toContain(await proposalState(p.proposalId));
  });

  it('two workers sweeping, or a sweep racing a late signature, expire a round once', async () => {
    const p = await propose();
    const q = await propose('pay-2').catch(() => null); // one open round per vault: refused
    expect(q).toBeNull();
    later(TTL_S * 1000 + 1000);
    const [a, b] = await Promise.all([svc.sweep(), svc.sweep()]);
    expect(a.expired + b.expired).toBe(1);
    await expect(sign('ana', p)).rejects.toMatchObject({ code: 'ROUND_NOT_OPEN' });
    expect(await count('round.expired')).toBe(1);

    // The same race with the lazy expiry in addSignature.
    const r = await propose('pay-3');
    later(TTL_S * 1000 + 1000);
    const [swept, signed] = await Promise.allSettled([svc.sweep(), sign('ana', r)]);
    expect(signed).toMatchObject({ status: 'rejected', reason: { code: expect.stringMatching(/^ROUND_(EXPIRED|NOT_OPEN)$/) } });
    expect(swept.status).toBe('fulfilled');
    expect(await count('round.expired')).toBe(2);
    expect((await trail()).verification).toMatchObject({ ok: true });
  });

  it('two workers confirming the same landed transaction record it once', async () => {
    const p = await propose();
    await sign('ana', p);
    await sign('ben', p);
    const [a, b] = await Promise.all([svc.confirmRound(p.roundId), svc.confirmRound(p.roundId)]);
    expect([a.state, b.state]).toEqual(['confirmed', 'confirmed']);
    expect(await count('transaction.confirmed')).toBe(1);
    expect(await count('vault.observed_refreshed')).toBe(1);
  });
});

describe('sweep and cancel (S4)', () => {
  it('the sweep expires open rounds past their time limit; the vault can take a new payment', async () => {
    const p = await propose();
    await sign('ana', p);
    expect(await svc.sweep()).toEqual({ expired: 0, recovered: 0 });
    later(TTL_S * 1000 + 1000);
    expect(await svc.sweep()).toEqual({ expired: 1, recovered: 0 });
    expect(await roundState(p.roundId)).toBe('expired');
    expect(await proposalState(p.proposalId)).toBe('EXPIRED');
    const rec = (await trail()).records.at(-1)!;
    expect(rec).toMatchObject({ eventType: 'round.expired', actor: 'system:sweeper', subjectRef: `round:${p.roundId}`, payload: { proposalState: 'EXPIRED' } });
    expect(await svc.sweep()).toEqual({ expired: 0, recovered: 0 });
    await expect(propose('next')).resolves.toMatchObject({ roundId: expect.any(String) });
  });

  it('owners and admins can stop an open round; approvers, preparers and viewers cannot', async () => {
    const p = await propose();
    await sign('ana', p);
    for (const who of ['ben', 'pam', 'vic'])
      await expect(svc.cancelRound({ actor: people[who]!, roundId: p.roundId })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await roundState(p.roundId)).toBe('open');

    expect(await svc.cancelRound({ actor: people.dee!, roundId: p.roundId, reason: 'wrong supplier account' })).toEqual({ state: 'cancelled' });
    expect(await roundState(p.roundId)).toBe('cancelled');
    expect(await proposalState(p.proposalId)).toBe('CANCELLED');
    const rec = (await trail()).records.at(-1)!;
    expect(rec).toMatchObject({ eventType: 'round.cancelled', actor: `person:${people.dee}`, payload: { reason: 'wrong supplier account', signaturesHeld: 1, proposalState: 'CANCELLED' } });
    // Nothing more happens to it: no signatures, no second cancel, no submission.
    await expect(sign('ben', p)).rejects.toMatchObject({ code: 'ROUND_NOT_OPEN' });
    await expect(svc.cancelRound({ actor: people.cy!, roundId: p.roundId })).rejects.toMatchObject({ code: 'ROUND_NOT_OPEN', status: 409 });
    expect(await submissions(p.roundId)).toEqual([]);
    // The lane is free again, and an owner can stop the next one.
    const q = await propose('pay-2');
    expect(await svc.cancelRound({ actor: people.cy!, roundId: q.roundId })).toEqual({ state: 'cancelled' });
    await expect(svc.cancelRound({ actor: people.cy!, roundId: (await propose('pay-3')).roundId, reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'REASON_TOO_LONG' });
  });
});

describe('over HTTP: cancel, and a ticket after its signature', () => {
  const CONSOLE = 'https://console.test';
  let app: FastifyInstance;
  let auth: AuthService;
  let mailer: ConsoleMailer;
  beforeEach(() => {
    mailer = new ConsoleMailer();
    auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now: () => now });
    app = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: true });
  });
  afterEach(() => app.close());
  const login = async (who: string) => {
    await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email: `${who}@example.com` } });
    await auth.settled();
    const token = mailer.sent.at(-1)!.link.split('#token=')[1]!;
    const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } });
    return (r.headers['set-cookie'] as string).split(';')[0]!;
  };
  const cancel = (roundId: string, headers: Record<string, string>) => app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/cancel`, headers, payload: { reason: 'duplicate' } });

  it('works for an owner or admin in the console; refused for approvers, viewers, other sites and signing tickets', async () => {
    const p = await propose();
    // A signing ticket is for signing: even an owner's ticket cannot stop a round.
    const { ticket } = await auth.issueSigningTicket(people.cy!, p.roundId, null);
    expect((await cancel(p.roundId, { authorization: `Bearer ${ticket}` })).json()).toMatchObject({ error: { code: 'TICKET_SCOPE' } });
    const ana = await login('ana');
    const anaRes = await cancel(p.roundId, { cookie: ana, origin: CONSOLE });
    expect([anaRes.statusCode, anaRes.json().error.code]).toEqual([403, 'FORBIDDEN']);
    const vic = await login('vic');
    expect((await cancel(p.roundId, { cookie: vic, origin: CONSOLE })).statusCode).toBe(403);
    const cy = await login('cy');
    expect((await cancel(p.roundId, { cookie: cy, origin: 'https://evil.test' })).json()).toMatchObject({ error: { code: 'BAD_ORIGIN' } });
    expect(await roundState(p.roundId)).toBe('open');

    const ok = await cancel(p.roundId, { cookie: cy, origin: CONSOLE });
    expect([ok.statusCode, ok.json()]).toEqual([200, { state: 'cancelled' }]);
    expect((await trail()).records.at(-1)).toMatchObject({ eventType: 'round.cancelled', payload: { reason: 'duplicate' } });
    expect((await cancel(p.roundId, { cookie: cy, origin: CONSOLE })).statusCode).toBe(409);
  });

  it('a signing ticket is used up once its signature is stored, even if nothing could be submitted after it', async () => {
    const p = await propose();
    await sign('ana', p);
    chain.accounts.delete(vault.publicKey()); // the vault vanished (merged away, or a testnet reset)
    const ben = await login('ben');
    const { ticket } = (await app.inject({ method: 'POST', url: `/v1/rounds/${p.roundId}/ticket`, headers: { cookie: ben, origin: CONSOLE } })).json();
    const bearer = { authorization: `Bearer ${ticket}` };
    const signed = await app.inject({ method: 'POST', url: `/v1/rounds/${p.roundId}/signatures`, headers: bearer, payload: { publicKey: keys.ben.publicKey(), signature: signature('ben', p) } });
    expect(signed.statusCode).toBe(200);
    expect(signed.json()).toMatchObject({ state: 'open', submission: { reason: expect.stringContaining('no longer exists') } });
    expect((await db.query<{ used_at: unknown }>('SELECT used_at FROM signing_tickets')).rows[0]!.used_at).not.toBeNull();
    // No second write with the same ticket.
    const again = await app.inject({ method: 'POST', url: `/v1/rounds/${p.roundId}/reject`, headers: bearer, payload: {} });
    expect([again.statusCode, again.json().error.code]).toEqual([401, 'TICKET_INVALID']);
    expect(await roundState(p.roundId)).toBe('open');
    expect(await count('signature.added')).toBe(2);
  });
});

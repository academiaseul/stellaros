import { beforeEach, describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { KernelService, ServiceError, type Role } from '../src/service.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const keys = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };
const payee = kp(8);
const NOW = new Date('2026-10-10T12:00:00.000Z');

let db: Db;
let chain: FakeChainAccess;
let svc: KernelService;
let orgId: string;
const people: Record<string, string> = {};

async function setup(opts: { badSigners?: boolean } = {}) {
  db = await createPgliteDb();
  await migrate(db);
  chain = new FakeChainAccess('testnet');
  svc = new KernelService({ db, chain, now: () => NOW });
  const roles: [string, Role][] = [['ana', 'approver'], ['ben', 'approver'], ['cy', 'owner'], ['dee', 'admin'], ['pam', 'preparer'], ['vic', 'viewer'], ['safe', 'admin']];
  const org = await svc.bootstrapOrg({ name: 'Acme', members: roles.map(([displayName, role]) => ({ displayName, role })) });
  orgId = org.orgId;
  for (const m of org.members) people[m.displayName] = m.personId;
  const device = { ana: 'in_app', ben: 'ledger', cy: 'ledger', dee: 'ledger', safe: 'hardware_other' } as const;
  for (const [name, k] of Object.entries(keys)) {
    await svc.registerSigningKey({
      personId: people[name]!,
      publicKey: k.publicKey(),
      deviceClass: device[name as keyof typeof device],
      ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
      proof: sep53Sign(k, keyRegistrationMessage(people[name]!, k.publicKey())),
    });
  }
  chain.addAccount({
    address: vault.publicKey(),
    sequence: 5000n,
    balanceStroops: 1_000_000_000n,
    masterWeight: 0,
    thresholds: opts.badSigners ? { low: 2, medium: 2, high: 8 } : { low: 4, medium: 4, high: 8 },
    signers: [
      { key: keys.ana.publicKey(), weight: 2, kind: 'ed25519' },
      { key: keys.ben.publicKey(), weight: 2, kind: 'ed25519' },
      { key: keys.cy.publicKey(), weight: 3, kind: 'ed25519' },
      { key: keys.dee.publicKey(), weight: 3, kind: 'ed25519' },
      { key: keys.safe.publicKey(), weight: 3, kind: 'ed25519' },
    ],
  });
  chain.addAccount({ address: payee.publicKey(), sequence: 1n, balanceStroops: 0n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
}

const sign = (txXdr: string, k: Keypair) => (TransactionBuilder.fromXDR(txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(k);

async function importAndPropose(idem = 'pay-1') {
  const w = await svc.importVault({ orgId, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' });
  const p = await svc.proposePayment({ orgId, actor: people.pam!, walletId: w.walletId, idempotencyKey: idem, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '12.5', memo: 'INV-42' });
  return { w, p };
}

describe('KernelService: happy path', () => {
  beforeEach(() => setup());

  it('import → propose → two approvers sign → submit → confirm, with a verified audit chain', async () => {
    const { w, p } = await importAndPropose();
    expect(w.status).toBe('active');
    expect(p.state).toBe('SIGNING');
    expect(p.explanation!.completeness).toBe('full');
    expect(p.explanation!.operations[0]!.summary).toBe(`Pay 12.5 XLM from ${vault.publicKey()} to ${payee.publicKey()}.`);

    const round = await svc.getRound(people.ana!, p.roundId!);
    expect(round.required).toBe('medium');
    expect(round.explanationHash).toBe(p.explanationHash);

    const first = await svc.addSignature({ actor: people.ana!, roundId: p.roundId!, publicKey: keys.ana.publicKey(), signature: sign(round.txXdr, keys.ana) });
    expect(first.state).toBe('open');
    expect(first.coverage).toMatchObject({ needed: 4, present: 2, met: false });

    const second = await svc.addSignature({ actor: people.ben!, roundId: p.roundId!, publicKey: keys.ben.publicKey(), signature: sign(round.txXdr, keys.ben) });
    expect(second.state).toBe('submitted');

    expect(await svc.confirmRound(p.roundId!)).toEqual({ state: 'confirmed' });
    expect((await svc.getProposal(orgId, people.vic!, p.proposalId)).state).toBe('CONFIRMED');
    expect((await chain.getAccount(payee.publicKey()))!.balanceStroops).toBe(125_000_000n);

    const trail = await svc.auditTrail(orgId, people.cy!);
    expect(trail.verification).toMatchObject({ ok: true });
    expect(trail.records.map((r) => r.eventType)).toEqual([
      'org.created',
      ...Array(5).fill('signing_key.registered'), // ana, ben, cy, dee, safe (setup)
      'wallet.imported',
      'proposal.created',
      'round.opened',
      'signature.added',
      'signature.added',
      'round.threshold_met',
      'round.submitted',
      'transaction.confirmed',
      'vault.observed_refreshed', // the vault's sequence moved on; the new chain read is recorded
    ]);
  });

  it('is idempotent on the idempotency key', async () => {
    const { w, p } = await importAndPropose('same');
    const same = { orgId, actor: people.pam!, walletId: w.walletId, idempotencyKey: 'same', destination: payee.publicKey(), asset: { code: 'XLM' } as const, memo: 'INV-42' };
    const again = await svc.proposePayment({ ...same, amount: '12.50' });
    expect(again.proposalId).toBe(p.proposalId);
    // Another payment, or another person, under the same key is not a retry: nobody is told
    // "created" for a payment that is not the one they sent.
    await expect(svc.proposePayment({ ...same, amount: '999' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
    await expect(svc.proposePayment({ ...same, amount: '12.5', actor: people.cy! })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
  });

  it('allows one open round per vault (lanes off until device spikes pass)', async () => {
    const { w } = await importAndPropose('a');
    await expect(
      svc.proposePayment({ orgId, actor: people.pam!, walletId: w.walletId, idempotencyKey: 'b', destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '1' }),
    ).rejects.toMatchObject({ code: 'LANE_FULL', status: 409 });
  });
});

describe('KernelService: refusals', () => {
  beforeEach(() => setup());

  it('viewers cannot propose; preparers cannot sign', async () => {
    const w = await svc.importVault({ orgId, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' });
    await expect(
      svc.proposePayment({ orgId, actor: people.vic!, walletId: w.walletId, idempotencyKey: 'v', destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '1' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const p = await svc.proposePayment({ orgId, actor: people.pam!, walletId: w.walletId, idempotencyKey: 'p', destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '1' });
    const round = await svc.getRound(people.pam!, p.roundId!);
    await expect(svc.addSignature({ actor: people.pam!, roundId: p.roundId!, publicKey: keys.ana.publicKey(), signature: sign(round.txXdr, keys.ana) })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('you can only sign with your own registered key', async () => {
    const { p } = await importAndPropose();
    const round = await svc.getRound(people.ben!, p.roundId!);
    await expect(svc.addSignature({ actor: people.ben!, roundId: p.roundId!, publicKey: keys.ana.publicKey(), signature: sign(round.txXdr, keys.ana) })).rejects.toMatchObject({ code: 'KEY_NOT_YOURS' });
  });

  it('a signature over a different transaction is rejected', async () => {
    const { p } = await importAndPropose();
    // A real signature by Ana, but over some other transaction's hash.
    const foreign = Buffer.from(keys.ana.sign(Buffer.alloc(32, 7))).toString('base64');
    await expect(svc.addSignature({ actor: people.ana!, roundId: p.roundId!, publicKey: keys.ana.publicKey(), signature: foreign })).rejects.toMatchObject({ code: 'SIGNATURE_REJECTED' });
  });

  it('a vault whose signer setup fails the checker imports read-only and cannot pay', async () => {
    await setup({ badSigners: true }); // low/medium 2: one approver could pay alone
    const w = await svc.importVault({ orgId, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' });
    expect(w.status).toBe('read_only');
    expect(w.report.findings.map((f) => f.rule)).toContain('C2');
    await expect(
      svc.proposePayment({ orgId, actor: people.pam!, walletId: w.walletId, idempotencyKey: 'x', destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '1' }),
    ).rejects.toMatchObject({ code: 'WALLET_NOT_ACTIVE' });
  });

  it('rejects bad amounts, memos and destinations before building anything', async () => {
    const w = await svc.importVault({ orgId, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' });
    const base = { orgId, actor: people.pam!, walletId: w.walletId, destination: payee.publicKey(), asset: { code: 'XLM' } as const };
    await expect(svc.proposePayment({ ...base, idempotencyKey: '1', amount: '1.00000001' })).rejects.toMatchObject({ code: 'AMOUNT_PRECISION' });
    await expect(svc.proposePayment({ ...base, idempotencyKey: '2', amount: '0' })).rejects.toMatchObject({ code: 'AMOUNT_NOT_POSITIVE' });
    await expect(svc.proposePayment({ ...base, idempotencyKey: '3', amount: '1', memo: 'x'.repeat(29) })).rejects.toMatchObject({ code: 'MEMO_TOO_LONG' });
    await expect(svc.proposePayment({ ...base, idempotencyKey: '4', amount: '1', destination: 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE' })).rejects.toMatchObject({ code: 'INVALID_DESTINATION' });
  });

  it('if signers change on chain mid-round, it does not submit an under-signed transaction', async () => {
    const { p } = await importAndPropose();
    const round = await svc.getRound(people.ana!, p.roundId!);
    // Someone raises medium to 6 outside StellarOS.
    (await chain.accounts.get(vault.publicKey()))!.thresholds.medium = 6;
    chain.accounts.get(vault.publicKey())!.thresholds.low = 6;
    await svc.addSignature({ actor: people.ana!, roundId: p.roundId!, publicKey: keys.ana.publicKey(), signature: sign(round.txXdr, keys.ana) });
    const res = await svc.addSignature({ actor: people.ben!, roundId: p.roundId!, publicKey: keys.ben.publicKey(), signature: sign(round.txXdr, keys.ben) });
    expect(res.state).toBe('open'); // dry run on stale state passes, fresh re-check refuses
    expect((await svc.getProposal(orgId, people.cy!, p.proposalId)).state).toBe('SIGNING');
    const events = (await svc.auditTrail(orgId, people.cy!)).records.map((r) => r.eventType);
    expect(events).toContain('round.recheck_failed');
    expect(events).not.toContain('round.submitted');
  });

  it('an approver can reject; the round closes', async () => {
    const { p } = await importAndPropose();
    expect(await svc.rejectRound({ actor: people.ben!, roundId: p.roundId!, reason: 'wrong invoice' })).toEqual({ state: 'rejected' });
    expect((await svc.getProposal(orgId, people.cy!, p.proposalId)).state).toBe('REJECTED');
  });

  it('key registration requires a valid SEP-53 proof', async () => {
    const k = Keypair.random();
    await expect(svc.registerSigningKey({ personId: people.ana!, publicKey: k.publicKey(), deviceClass: 'ledger', proof: sep53Sign(k, 'something else') })).rejects.toBeInstanceOf(ServiceError);
  });
});

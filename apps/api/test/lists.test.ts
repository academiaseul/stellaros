import { describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { KernelService } from '../src/service.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));

async function setup() {
  const db = await createPgliteDb();
  await migrate(db);
  const chain = new FakeChainAccess('testnet');
  const svc = new KernelService({ db, chain, now: () => new Date('2026-10-15T12:00:00Z') });
  const vault = kp(1);
  const keys = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };
  chain.addAccount({
    address: vault.publicKey(), sequence: 10n, balanceStroops: 1_000_000_000n, masterWeight: 0, thresholds: { low: 4, medium: 4, high: 8 },
    signers: [2, 2, 3, 3, 3].map((w, i) => ({ key: Object.values(keys)[i]!.publicKey(), weight: w, kind: 'ed25519' as const })),
  });
  chain.addAccount({ address: kp(8).publicKey(), sequence: 1n, balanceStroops: 0n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
  const org = await svc.bootstrapOrg({ name: 'Acme', members: ['ana:approver', 'ben:approver', 'cy:owner', 'dee:admin', 'safe:admin', 'pam:preparer'].map((s) => ({ displayName: s.split(':')[0]!, role: s.split(':')[1] as never })) });
  const pid = (n: string) => org.members.find((m) => m.displayName === n)!.personId;
  for (const [n, k] of Object.entries(keys))
    await svc.registerSigningKey({ personId: pid(n), publicKey: k.publicKey(), deviceClass: 'ledger', ...(n === 'safe' ? { signerRole: 'cold_backup' as const } : {}), proof: sep53Sign(k, keyRegistrationMessage(pid(n), k.publicKey())) });
  const w = await svc.importVault({ orgId: org.orgId, actor: pid('cy'), address: vault.publicKey(), purpose: 'operating' });
  return { svc, org, pid, keys, w };
}

describe('console list endpoints', () => {
  it('lists vaults with thresholds, signers and checker findings', async () => {
    const { svc, org, pid } = await setup();
    const [v] = await svc.listWallets(org.orgId, pid('pam'));
    expect(v).toMatchObject({ purpose: 'operating', status: 'active', thresholds: { low: 4, medium: 4, high: 8 }, findings: [], unknownKeys: [] });
    expect(v!.signers).toHaveLength(5);
  });

  it('marks "needs your approval" only for people holding a vault key who have not signed', async () => {
    const { svc, org, pid, keys, w } = await setup();
    const p = await svc.proposePayment({ orgId: org.orgId, actor: pid('pam'), walletId: w.walletId, idempotencyKey: 'k1', destination: kp(8).publicKey(), asset: { code: 'XLM' }, amount: '5', memo: 'INV-1' });
    const needs = async (who: string) => (await svc.listProposals(org.orgId, pid(who)))[0]!.needsMe;
    expect(await needs('ana')).toBe(true);
    expect(await needs('pam')).toBe(false); // preparer holds no key
    const round = await svc.getRound(pid('ana'), p.roundId!);
    const sig = (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(keys.ana);
    await svc.addSignature({ actor: pid('ana'), roundId: p.roundId!, publicKey: keys.ana.publicKey(), signature: sig });
    expect(await needs('ana')).toBe(false); // already signed
    expect(await needs('ben')).toBe(true);
    const row = (await svc.listProposals(org.orgId, pid('cy')))[0]!;
    expect(row).toMatchObject({ amount: '5', asset: 'XLM', memo: 'INV-1', signatures: 1, roundState: 'open' });
  });

  it('the confirmation worker finalises submitted rounds', async () => {
    const { svc, org, pid, keys, w } = await setup();
    const p = await svc.proposePayment({ orgId: org.orgId, actor: pid('pam'), walletId: w.walletId, idempotencyKey: 'k2', destination: kp(8).publicKey(), asset: { code: 'XLM' }, amount: '1' });
    const round = await svc.getRound(pid('ana'), p.roundId!);
    for (const n of ['ana', 'ben'] as const) {
      const sig = (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(keys[n]);
      await svc.addSignature({ actor: pid(n), roundId: p.roundId!, publicKey: keys[n].publicKey(), signature: sig });
    }
    expect(await svc.confirmPending()).toEqual({ checked: 1, finished: 1 });
    expect((await svc.getProposal(org.orgId, pid('cy'), p.proposalId)).state).toBe('CONFIRMED');
    expect(await svc.confirmPending()).toEqual({ checked: 0, finished: 0 });
  });

  it('owners and admins invite teammates; only owners add owners; duplicates refused; audited', async () => {
    const { svc, org, pid } = await setup();
    const added = await svc.inviteMember({ orgId: org.orgId, actor: pid('dee'), email: ' New.Person@Example.com ', displayName: 'New', role: 'approver' });
    expect(added).toMatchObject({ email: 'new.person@example.com', role: 'approver' });
    await expect(svc.inviteMember({ orgId: org.orgId, actor: pid('dee'), email: 'boss@example.com', displayName: 'Boss', role: 'owner' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.inviteMember({ orgId: org.orgId, actor: pid('ana'), email: 'x@example.com', displayName: 'X', role: 'viewer' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.inviteMember({ orgId: org.orgId, actor: pid('cy'), email: 'new.person@example.com', displayName: 'Dup', role: 'viewer' })).rejects.toMatchObject({ code: 'ALREADY_MEMBER' });
    const members = await svc.listMembers(org.orgId, pid('ana'));
    expect(members.find((m) => m.email === 'new.person@example.com')).toMatchObject({ role: 'approver', signingKeys: [], keys: [] });
    // Each registered key with its code and class (the console shows them).
    expect(members.find((m) => m.personId === pid('safe'))!.keys).toEqual([expect.objectContaining({ deviceClass: 'ledger', declared: false, registeredVia: 'development', code: expect.stringMatching(/^G[A-Z2-7]{3} [A-Z2-7]{4} … [A-Z2-7]{4} [A-Z2-7]{4}$/) })]);
    const records = (await svc.auditTrail(org.orgId, pid('cy'))).records.filter((r) => r.eventType === 'member.added');
    expect(records.at(-1)!.payload).toEqual({ role: 'approver', existingKeys: [] }); // a new person has no keys yet
  });

  it('an approver cannot read the audit log; viewers and owners can', async () => {
    const { svc, org, pid } = await setup();
    await expect(svc.auditTrail(org.orgId, pid('ana'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.auditTrail(org.orgId, pid('cy'))).resolves.toMatchObject({ verification: { ok: true } });
  });
});

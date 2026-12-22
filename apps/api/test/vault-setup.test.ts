import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { ChainError, FakeChainAccess, type SubmitOutcome } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { verifyChain, readChain } from '@stellaros/audit';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { KernelService } from '../src/service.js';
import { VaultSetupService, type PlanMember } from '../src/vault-setup.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const db = await createPgliteDb();
  await migrate(db);
  const chain = new FakeChainAccess('testnet');
  const kernel = new KernelService({ db, chain });
  const vs = new VaultSetupService(db, chain, kernel, {
    fund: async (pub) => chain.addAccount({ address: pub, sequence: 500n, balanceStroops: 100_000_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] }),
    pollMs: 5,
  });
  const org = await kernel.bootstrapOrg({ name: 'Acme', members: ['ana:approver', 'ben:approver', 'cy:owner', 'dee:admin', 'safe:admin'].map((s) => ({ displayName: s.split(':')[0]!, role: s.split(':')[1] as never })) });
  const pid = (n: string) => org.members.find((m) => m.displayName === n)!.personId;
  const keys = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };
  for (const [n, k] of Object.entries(keys))
    await kernel.registerSigningKey({ personId: pid(n), publicKey: k.publicKey(), deviceClass: n === 'safe' ? 'hardware_other' : 'ledger', proof: sep53Sign(k, keyRegistrationMessage(pid(n), k.publicKey())) });
  const members: PlanMember[] = [
    { personId: pid('ana'), publicKey: keys.ana.publicKey(), role: 'approver' },
    { personId: pid('ben'), publicKey: keys.ben.publicKey(), role: 'approver' },
    { personId: pid('cy'), publicKey: keys.cy.publicKey(), role: 'owner' },
    { personId: pid('dee'), publicKey: keys.dee.publicKey(), role: 'admin' },
    { personId: pid('safe'), publicKey: keys.safe.publicKey(), role: 'cold_backup' },
  ];
  return { db, chain, kernel, vs, org, pid, keys, members };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(() => vi.restoreAllMocks());

describe('create a vault from the console', () => {
  it('plans, funds, builds one setup transaction, signs with a throwaway key, and imports an ACTIVE vault', async () => {
    const { vs, org, pid, members, chain, kernel } = ctx;
    const plan = await vs.plan(org.orgId, pid('cy'), members);
    expect(plan).toMatchObject({ thresholds: { low: 4, medium: 4, high: 8 }, tier: 'two_of_three' });

    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const temp = Keypair.random(); // generated on the signing origin; never sent to the server
    await vs.fund(ticket, temp.publicKey());
    const built = await vs.build(ticket);
    expect(built.explanation.completeness).toBe('full');
    expect(built.explanation.operations).toHaveLength(6); // 5 signers + master 0 / thresholds
    expect(built.explanation.operations.every((o) => o.threshold === 'high')).toBe(true);

    const tx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    const done = await vs.submit(ticket, tx.toXDR());
    expect(done).toMatchObject({ status: 'active', address: temp.publicKey() });

    const onChain = (await chain.getAccount(temp.publicKey()))!;
    expect(onChain.masterWeight).toBe(0);
    expect(onChain.thresholds).toEqual({ low: 4, medium: 4, high: 8 });
    const [vault] = await kernel.listWallets(org.orgId, pid('cy'));
    expect(vault).toMatchObject({ status: 'active', findings: [] });
  });

  it('audits every setup step, in the same transactions as the changes, with no ticket in the log', async () => {
    const { vs, org, pid, members, kernel, db, keys } = ctx;
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const first = Keypair.random();
    await vs.fund(ticket, first.publicKey());
    await vs.build(ticket);
    const temp = Keypair.random(); // the signing page restarted with a new temporary key
    await vs.fund(ticket, temp.publicKey());
    const built = await vs.build(ticket);
    const tx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    const done = await vs.submit(ticket, tx.toXDR());

    const { records, verification } = await kernel.auditTrail(org.orgId, pid('cy'));
    expect(verification).toMatchObject({ ok: true });
    const setup = records.filter((r) => r.subjectRef.startsWith('vault_setup:') || r.eventType === 'wallet.imported');
    expect(setup.map((r) => r.eventType)).toEqual([
      'vault_setup.started',
      'vault_setup.funded',
      'vault_setup.built',
      'vault_setup.funded',
      'vault_setup.built',
      'vault_setup.submitted',
      'signing_key.roles_set',
      'wallet.imported',
      'vault_setup.completed',
    ]);
    expect(new Set(setup.filter((r) => r.eventType !== 'wallet.imported').map((r) => r.subjectRef)).size).toBe(1); // one setup, one reference
    expect(setup.every((r) => r.actor === `person:${pid('cy')}`)).toBe(true);
    expect(setup[3]!.payload).toMatchObject({ newAccount: temp.publicKey(), restarted: true, previousAccount: first.publicKey() });
    expect(setup[5]!.payload).toMatchObject({ newAccount: temp.publicKey(), txHash: built.txHash });
    expect(setup[6]!.payload.roles).toContainEqual({ publicKey: keys.safe.publicKey(), role: 'cold_backup', previousRole: null });
    expect(setup[8]!.payload).toMatchObject({ walletId: done.walletId, address: temp.publicKey(), txHash: built.txHash });
    // Neither the ticket nor its hash reaches the append-only log.
    const tokenHash = (await db.query<{ token_hash: string }>('SELECT token_hash FROM vault_setups')).rows[0]!.token_hash;
    const log = JSON.stringify(records);
    expect(log).not.toContain(ticket);
    expect(log).not.toContain(tokenHash);
  });

  it('if the import fails after the setup transaction landed, the signer roles and the completion roll back with it', async () => {
    const { vs, org, pid, members, kernel, db, keys } = ctx;
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const temp = Keypair.random();
    await vs.fund(ticket, temp.publicKey());
    const built = await vs.build(ticket);
    // Someone imports the new account by hand first, so the setup's own import hits the unique address.
    await kernel.importVault({ orgId: org.orgId, actor: pid('cy'), address: temp.publicKey(), purpose: 'operating' });
    const tx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    await expect(vs.submit(ticket, tx.toXDR())).rejects.toThrow(/already a vault/); // inside the import, after the roles were written (409 ALREADY_IMPORTED)
    const role = (await db.query<{ signer_role: string | null }>('SELECT signer_role FROM signing_keys WHERE public_key = $1', [keys.safe.publicKey()])).rows[0]!.signer_role;
    expect(role).toBeNull();
    expect((await db.query<{ completed_at: string | null }>('SELECT completed_at FROM vault_setups')).rows[0]!.completed_at).toBeNull();
    const events = (await kernel.auditTrail(org.orgId, pid('cy'))).records.map((r) => r.eventType);
    expect(events).not.toContain('signing_key.roles_set');
    expect(events).not.toContain('vault_setup.completed');
  });

  it('only owners and admins can create vaults', async () => {
    const { vs, org, pid, members } = ctx;
    await expect(vs.plan(org.orgId, pid('ana'), members)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses unregistered keys and impossible team shapes', async () => {
    const { vs, org, pid, members } = ctx;
    await expect(vs.plan(org.orgId, pid('cy'), [...members.slice(0, 4), { personId: pid('safe'), publicKey: Keypair.random().publicKey(), role: 'cold_backup' }])).rejects.toMatchObject({ code: 'KEY_NOT_REGISTERED' });
    const onlyApprovers = members.filter((m) => m.role === 'approver').concat(members.filter((m) => m.role === 'cold_backup'));
    await expect(vs.plan(org.orgId, pid('cy'), onlyApprovers)).rejects.toMatchObject({ code: 'PLAN_IMPOSSIBLE' });
    // A cold backup that is not a hardware key: refused, naming rule C5.
    const softBackup = members.map((m) => (m.role === 'cold_backup' ? { ...m, publicKey: ctx.keys.dee.publicKey(), personId: pid('dee') } : m.role === 'admin' ? { ...m, publicKey: ctx.keys.safe.publicKey(), personId: pid('safe') } : m));
    await ctx.db.query(`UPDATE signing_keys SET device_class = 'external_wallet' WHERE public_key = $1`, [ctx.keys.dee.publicKey()]);
    await expect(vs.plan(org.orgId, pid('cy'), softBackup)).rejects.toMatchObject({ code: 'PLAN_IMPOSSIBLE', message: expect.stringMatching(/^C5: the cold-backup key must be a hardware key$/) });
  });

  it("the plan names each signer and says whether a key's hardware was only declared (for the signing page)", async () => {
    const { vs, org, pid, members, keys } = ctx;
    const plan = await vs.plan(org.orgId, pid('cy'), members);
    expect(plan.signers.find((s) => s.key === keys.safe.publicKey())).toMatchObject({ personId: pid('safe'), displayName: 'safe', role: 'cold_backup', device: 'hardware_other', declared: false });
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    expect((await vs.get(ticket)).plan.signers.map((s) => s.displayName).sort()).toEqual(['ana', 'ben', 'cy', 'dee', 'safe']);
  });

  it('rejects a tampered or wrongly signed setup transaction', async () => {
    const { vs, org, pid, members } = ctx;
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'reserve', members);
    const temp = Keypair.random();
    await vs.fund(ticket, temp.publicKey());
    const built = await vs.build(ticket);
    const wrong = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    wrong.sign(Keypair.random());
    await expect(vs.submit(ticket, wrong.toXDR())).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    const extra = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    extra.sign(temp);
    extra.sign(Keypair.random());
    await expect(vs.submit(ticket, extra.toXDR())).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
  });

  it('setup links expire after 30 minutes', async () => {
    const { db, chain, kernel, org, pid, members } = ctx;
    let now = new Date('2026-10-16T10:00:00Z');
    const vs = new VaultSetupService(db, chain, kernel, { now: () => now, fund: async () => undefined });
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    now = new Date(now.getTime() + 31 * 60_000);
    await expect(vs.get(ticket)).rejects.toMatchObject({ code: 'SETUP_INVALID' });
  });
});

describe('a setup interrupted after it was sent can be finished by sending it again', () => {
  /** A setup built for a fresh temporary account and signed by it, ready to submit. */
  async function signedSetup() {
    const { vs, org, pid, members } = ctx;
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const temp = Keypair.random();
    await vs.fund(ticket, temp.publicKey());
    const built = await vs.build(ticket);
    const tx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    return { ticket, temp, signed: tx.toXDR() };
  }
  const realSubmit = (tx: Parameters<FakeChainAccess['submit']>[0]) => FakeChainAccess.prototype.submit.call(ctx.chain, tx);
  const events = async () => (await ctx.kernel.auditTrail(ctx.org.orgId, ctx.pid('cy'))).records.map((r) => r.eventType);
  const safeRole = async () => (await ctx.db.query<{ signer_role: string | null }>('SELECT signer_role FROM signing_keys WHERE public_key = $1', [ctx.keys.safe.publicKey()])).rows[0]!.signer_role;
  /** The setup is complete: an active vault, the planned roles, and every record, once. */
  async function expectComplete(address: string) {
    const [vault] = await ctx.kernel.listWallets(ctx.org.orgId, ctx.pid('cy'));
    expect(vault).toMatchObject({ address, status: 'active' });
    expect(await safeRole()).toBe('cold_backup');
    const log = await events();
    for (const e of ['signing_key.roles_set', 'wallet.imported', 'vault_setup.completed']) expect(log.filter((x) => x === e)).toHaveLength(1);
    expect((await ctx.kernel.auditTrail(ctx.org.orgId, ctx.pid('cy'))).verification).toMatchObject({ ok: true });
  }

  it('the import fails once after the setup landed: a second submit imports it without sending it again', async () => {
    const { vs } = ctx;
    const { ticket, temp, signed } = await signedSetup();
    const submit = vi.spyOn(ctx.chain, 'submit');
    // The import's chain read: two providers one ledger apart.
    vi.spyOn(ctx.chain, 'getAccount').mockRejectedValueOnce(new ChainError('PROVIDER_MISMATCH', 'providers disagree'));
    await expect(vs.submit(ticket, signed)).rejects.toMatchObject({ code: 'PROVIDER_MISMATCH' });
    expect((await ctx.chain.getAccount(temp.publicKey()))!.masterWeight).toBe(0); // it is on the ledger
    expect(await safeRole()).toBeNull();

    await expect(vs.submit(ticket, signed)).resolves.toMatchObject({ status: 'active', address: temp.publicKey() });
    expect(submit).toHaveBeenCalledTimes(1);
    await expectComplete(temp.publicKey());
    expect((await events()).filter((e) => e === 'vault_setup.submitted')).toHaveLength(1);
  });

  it('the answer to the submission is lost after it applied: the setup is found by its hash and completed', async () => {
    const { vs } = ctx;
    const { ticket, temp, signed } = await signedSetup();
    vi.spyOn(ctx.chain, 'submit').mockImplementationOnce(async (tx) => {
      await realSubmit(tx);
      throw new ChainError('PROVIDER_UNAVAILABLE', 'no provider accepted the submission');
    });
    await expect(vs.submit(ticket, signed)).resolves.toMatchObject({ status: 'active' });
    await expectComplete(temp.publicKey());
    const sent = (await ctx.kernel.auditTrail(ctx.org.orgId, ctx.pid('cy'))).records.find((r) => r.eventType === 'vault_setup.submitted')!;
    expect(sent.payload).toMatchObject({ answer: 'unknown', error: 'PROVIDER_UNAVAILABLE' });
  });

  it('the network has not decided yet: SETUP_PENDING (try again), and the retry completes without sending again', async () => {
    const { vs, db } = ctx;
    const { ticket, temp, signed } = await signedSetup();
    const submit = vi.spyOn(ctx.chain, 'submit');
    let decided = false;
    vi.spyOn(ctx.chain, 'getOutcome').mockImplementation(async (h): Promise<SubmitOutcome> => (decided ? FakeChainAccess.prototype.getOutcome.call(ctx.chain, h) : { status: 'pending', hash: h }));
    await expect(vs.submit(ticket, signed)).rejects.toMatchObject({ code: 'SETUP_PENDING', status: 409 });
    expect((await db.query<{ completed_at: string | null }>('SELECT completed_at FROM vault_setups')).rows[0]!.completed_at).toBeNull();
    decided = true; // it landed
    await expect(vs.submit(ticket, signed)).resolves.toMatchObject({ status: 'active' });
    expect(submit).toHaveBeenCalledTimes(1);
    await expectComplete(temp.publicKey());
  });

  it('a txBadSeq refusal for a setup that already applied is checked by hash; a real refusal is reported', async () => {
    const { vs } = ctx;
    const { ticket, temp, signed } = await signedSetup();
    vi.spyOn(ctx.chain, 'submit').mockImplementationOnce(async (tx) => {
      await realSubmit(tx); // applied through another provider
      return { status: 'rejected', hash: Buffer.from(tx.hash()).toString('hex'), code: 'txBadSeq' };
    });
    await expect(vs.submit(ticket, signed)).resolves.toMatchObject({ status: 'active' });
    await expectComplete(temp.publicKey());

    ctx = await setup();
    const other = await signedSetup();
    vi.spyOn(ctx.chain, 'submit').mockImplementationOnce(async (tx) => ({ status: 'rejected', hash: Buffer.from(tx.hash()).toString('hex'), code: 'txInsufficientFee' }));
    await expect(ctx.vs.submit(other.ticket, other.signed)).rejects.toMatchObject({ code: 'SUBMIT_REJECTED', message: expect.stringContaining('txInsufficientFee') });
  });

  it('a provider that reports success for a setup that did not apply cannot complete it', async () => {
    const { vs, db } = ctx;
    const { ticket, signed } = await signedSetup();
    vi.spyOn(ctx.chain, 'getOutcome').mockImplementation(async (h) => ({ status: 'success', hash: h, ledger: 1 }));
    await expect(vs.submit(ticket, signed)).rejects.toMatchObject({ code: 'SETUP_NOT_APPLIED', status: 409 });
    expect((await db.query('SELECT 1 FROM wallets')).rows).toHaveLength(0);
    expect((await db.query<{ completed_at: string | null }>('SELECT completed_at FROM vault_setups')).rows[0]!.completed_at).toBeNull();
    expect(await safeRole()).toBeNull();
  });
});

describe('vaults are checked again with the signer roles they were added with (review findings COR2-1, HON2-2)', () => {
  /** Create a vault through the whole setup flow. */
  async function create(members: PlanMember[]) {
    const { vs, org, pid } = ctx;
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const temp = Keypair.random();
    await vs.fund(ticket, temp.publicKey());
    const tx = TransactionBuilder.fromXDR((await vs.build(ticket)).txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    const done = await vs.submit(ticket, tx.toXDR());
    return { ...done, walletId: done.walletId! };
  }
  const pay = (walletId: string) =>
    ctx.kernel.proposePayment({ orgId: ctx.org.orgId, actor: ctx.pid('cy'), walletId, idempotencyKey: crypto.randomUUID(), destination: Keypair.random().publicKey(), asset: { code: 'XLM' }, amount: '1' });
  const listed = async (walletId: string) => (await ctx.kernel.listWallets(ctx.org.orgId, ctx.pid('cy'))).find((w) => w.walletId === walletId)!;

  it("a later vault that gives a shared key another role leaves an earlier vault active and able to pay; a device-class change still counts", async () => {
    const { kernel, org, pid, members, keys, db } = ctx;
    // Gil, another admin with a Ledger key.
    const gil = (await kernel.inviteMember({ orgId: org.orgId, actor: pid('cy'), email: 'gil@example.com', displayName: 'gil', role: 'admin' })).personId;
    const gilKey = kp(8);
    await kernel.registerSigningKey({ personId: gil, publicKey: gilKey.publicKey(), deviceClass: 'ledger', proof: sep53Sign(gilKey, keyRegistrationMessage(gil, gilKey.publicKey())) });

    // V1: Safe's hardware key is the cold backup.
    const v1 = await create(members);
    expect(v1.status).toBe('active');
    const report = (await db.query<{ checker_report: { roles: Record<string, string> } }>('SELECT checker_report FROM wallets WHERE id = $1', [v1.walletId])).rows[0]!.checker_report;
    expect(report.roles).toEqual(Object.fromEntries(members.map((m) => [m.publicKey, m.role])));

    // V2: Gil's key is the cold backup, and Safe's key an admin key (Create vault's default for an admin).
    const v2 = await create([...members.filter((m) => m.role !== 'cold_backup'), { personId: pid('safe'), publicKey: keys.safe.publicKey(), role: 'admin' }, { personId: gil, publicKey: gilKey.publicKey(), role: 'cold_backup' }]);
    expect(v2.status).toBe('active');
    // Roles are stored per key, so V2's setup rewrote Safe's...
    expect((await db.query<{ signer_role: string }>('SELECT signer_role FROM signing_keys WHERE public_key = $1', [keys.safe.publicKey()])).rows[0]!.signer_role).toBe('admin');
    // ...but V1, unchanged on the network, is still checked with the roles it was added with.
    expect(await listed(v1.walletId)).toMatchObject({ status: 'active', importedStatus: 'active', findings: [] });
    expect((await listed(v2.walletId)).status).toBe('active');
    expect(await pay(v1.walletId)).toMatchObject({ state: 'SIGNING' });
    expect(await pay(v2.walletId)).toMatchObject({ state: 'SIGNING' });

    // A vault added before roles were stored falls back to each key's current role: here V1 then fails C5.
    await db.query(`UPDATE wallets SET checker_report = checker_report - 'roles' WHERE id = $1`, [v1.walletId]);
    const legacy = await listed(v1.walletId);
    expect(legacy.status).toBe('read_only');
    expect(legacy.findings).toContainEqual(expect.objectContaining({ rule: 'C5', severity: 'violation' }));
    await expect(pay(v1.walletId)).rejects.toMatchObject({ code: 'WALLET_NOT_ACTIVE', message: expect.stringContaining('C5') });
  });

  it("the device class is always today's: a cold backup whose hardware turns out to be only declared fails C5 with the switch off", async () => {
    const { members, keys, db } = ctx;
    const v1 = await create(members);
    expect((await listed(v1.walletId)).status).toBe('active');
    // As if Safe's key had been registered as declared hardware (the switch is off in this service).
    await db.query('UPDATE signing_keys SET declared_hardware = true WHERE public_key = $1', [keys.safe.publicKey()]);
    const now = await listed(v1.walletId);
    expect(now).toMatchObject({ status: 'read_only', importedStatus: 'active' });
    expect(now.findings).toContainEqual(expect.objectContaining({ rule: 'C5', severity: 'violation' }));
    await expect(pay(v1.walletId)).rejects.toMatchObject({ code: 'WALLET_NOT_ACTIVE', message: expect.stringContaining('C5') });
  });
});

describe('signer roles are stored per key', () => {
  it('a role change is recorded in every org the key owner belongs to, and both chains verify', async () => {
    const { vs, org, pid, members, kernel, db, keys } = ctx;
    // 'safe' is also a member of another organisation.
    const other = await kernel.bootstrapOrg({ name: 'Other', members: [{ displayName: 'olga', role: 'owner' }] });
    const olga = other.members[0]!.personId;
    await db.query('UPDATE persons SET email = $2 WHERE id = $1', [pid('safe'), 'safe@example.com']);
    await kernel.inviteMember({ orgId: other.orgId, actor: olga, email: 'safe@example.com', displayName: 'safe', role: 'approver' });

    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const temp = Keypair.random();
    await vs.fund(ticket, temp.publicKey());
    const built = await vs.build(ticket);
    const tx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    tx.sign(temp);
    await vs.submit(ticket, tx.toXDR());

    const here = (await kernel.auditTrail(org.orgId, pid('cy'))).records.filter((r) => r.eventType === 'signing_key.roles_set');
    expect(here).toHaveLength(1);
    expect(here[0]!.payload.roles).toHaveLength(5);
    const there = await kernel.auditTrail(other.orgId, olga);
    expect(there.verification).toMatchObject({ ok: true });
    const record = there.records.find((r) => r.eventType === 'signing_key.roles_set')!;
    // Only the keys of its own members, with where the change came from.
    expect(record.payload).toEqual({ roles: [{ publicKey: keys.safe.publicKey(), role: 'cold_backup', previousRole: null }], setupOrgId: org.orgId });
    expect(record.actor).toBe(`person:${pid('cy')}`);
    expect(verifyChain(await readChain(db, org.orgId))).toMatchObject({ ok: true });
  });
});

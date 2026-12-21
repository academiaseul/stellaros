import { describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { DemoBackend, type DemoRequest } from '../src/backend.js';

async function open(db?: Awaited<ReturnType<typeof createPgliteDb>>) {
  const d = db ?? (await createPgliteDb());
  if (!db) await migrate(d);
  return { db: d, be: await DemoBackend.open(d) };
}

/** Call the backend like the page does; throw on errors so the story reads top to bottom. */
const caller = (be: DemoBackend) => async <T = Record<string, unknown>>(req: DemoRequest): Promise<T> => {
  const res = await be.handle(req);
  if (res.status >= 400) throw new Error(`${req.method} ${req.path} → ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as T;
};

describe('public demo backend (in-browser story, run in Node)', () => {
  it('runs the guided story: phone key → create vault → propose → two approvals → confirmed → audit verifies', async () => {
    const { be } = await open();
    const call = caller(be);
    const world = await call<{ orgId: string; personas: { personId: string; displayName: string }[]; supplier: { address: string }; progress: Record<string, unknown> }>({ method: 'GET', path: '/demo/world' });
    const who = (n: string) => world.personas.find((p) => p.displayName === n)!.personId;
    const orgId = world.orgId;
    expect(world.progress).toMatchObject({ anaKey: false, vault: false, proposalId: null });

    // 1. Ana registers her phone key (the browser uses a non-extractable WebCrypto key; a Keypair stands in here).
    const phone = Keypair.random();
    const register = (persona: string) => be.handle({ method: 'POST', path: '/v1/signing-keys', persona, body: { publicKey: phone.publicKey(), deviceClass: 'in_app', proof: sep53Sign(phone, keyRegistrationMessage(persona, phone.publicKey())) } });
    expect(await register(who('Ana'))).toMatchObject({ status: 201, body: { status: 'registered' } });
    // As in the API: registering again (a reload) is harmless; the same key for someone else is refused.
    expect(await register(who('Ana'))).toMatchObject({ status: 200, body: { status: 'already_registered' } });
    expect(await register(who('Ben'))).toMatchObject({ status: 409, body: { error: { code: 'KEY_TAKEN' } } });

    // 2. Cy plans and creates the vault; the signing page's throwaway key signs the setup once.
    const members = (await call<{ personId: string; displayName: string; signingKeys: string[] }[]>({ method: 'GET', path: `/v1/orgs/${orgId}/members`, persona: who('Cy') }))
      .filter((m) => m.signingKeys.length)
      .map((m) => ({ personId: m.personId, publicKey: m.signingKeys[0]!, role: m.displayName === 'Cy' ? 'owner' : m.displayName === 'Safe' ? 'cold_backup' : 'approver' }));
    expect(members).toHaveLength(4);
    await call({ method: 'POST', path: `/v1/orgs/${orgId}/vaults/plan`, persona: who('Cy'), body: { members } });
    const { ticket: setup } = await call<{ ticket: string }>({ method: 'POST', path: `/v1/orgs/${orgId}/vaults/setup`, persona: who('Cy'), body: { purpose: 'operating', members } });
    const auth = { authorization: `Bearer ${setup}` };
    const temp = Keypair.random();
    await call({ method: 'POST', path: '/v1/vault-setup/fund', headers: auth, body: { publicKey: temp.publicKey() } });
    const built = await call<{ txXdr: string }>({ method: 'POST', path: '/v1/vault-setup/build', headers: auth, body: {} });
    const setupTx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    setupTx.sign(temp);
    expect(await call({ method: 'POST', path: '/v1/vault-setup/submit', headers: auth, body: { signedXdr: setupTx.toXDR() } })).toMatchObject({ status: 'active' });

    // 3. Pam (preparer) proposes a payment to the supplier.
    const [wallet] = await call<{ walletId: string; status: string }[]>({ method: 'GET', path: `/v1/orgs/${orgId}/wallets`, persona: who('Pam') });
    expect(wallet!.status).toBe('active');
    const p = await call<{ proposalId: string }>({
      method: 'POST',
      path: `/v1/orgs/${orgId}/proposals`,
      persona: who('Pam'),
      headers: { 'Idempotency-Key': 'demo-test-0001' },
      body: { walletId: wallet!.walletId, destination: world.supplier.address, asset: { code: 'XLM' }, amount: '250', memo: 'Invoice 1042' },
    });
    const detail = await call<{ roundId: string; explanation: { operations: { summary: string }[] } }>({ method: 'GET', path: `/v1/orgs/${orgId}/proposals/${p.proposalId}`, persona: who('Pam') });
    expect(detail.explanation.operations[0]!.summary).toContain('250');

    // A preparer cannot get a signing ticket at all (owners, admins and approvers only).
    const pamTicket = await be.handle({ method: 'POST', path: `/v1/rounds/${detail.roundId}/ticket`, persona: who('Pam') });
    expect(pamTicket).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } });

    // 4. Ana signs on her phone with a ticket for this round only.
    const { ticket: anaTicket } = await call<{ ticket: string }>({ method: 'POST', path: `/v1/rounds/${detail.roundId}/ticket`, persona: who('Ana') });
    const round = await call<{ txXdr: string }>({ method: 'GET', path: `/v1/rounds/${detail.roundId}`, headers: { authorization: `Bearer ${anaTicket}` } });
    const payTx = TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction;
    const sig = Buffer.from(phone.sign(Buffer.from(payTx.hash()))).toString('base64');
    expect(await call({ method: 'POST', path: `/v1/rounds/${detail.roundId}/signatures`, headers: { authorization: `Bearer ${anaTicket}` }, body: { publicKey: phone.publicKey(), signature: sig } })).toMatchObject({ state: 'open' });
    // The ticket does not work for anything but its own round.
    expect((await be.handle({ method: 'GET', path: `/v1/orgs/${orgId}/wallets`, headers: { authorization: `Bearer ${anaTicket}` } })).status).toBe(403);
    // Its one write is used: the round can still be read, but nothing more can be written with it.
    expect((await be.handle({ method: 'GET', path: `/v1/rounds/${detail.roundId}`, headers: { authorization: `Bearer ${anaTicket}` } })).status).toBe(200);
    const again = await be.handle({ method: 'POST', path: `/v1/rounds/${detail.roundId}/reject`, headers: { authorization: `Bearer ${anaTicket}` }, body: {} });
    expect(again).toMatchObject({ status: 401, body: { error: { code: 'TICKET_INVALID' } } });

    // 5. Ben approves on his (simulated) hardware key → threshold met → submitted → confirmed by the worker tick.
    const { ticket: benTicket } = await call<{ ticket: string }>({ method: 'POST', path: `/v1/rounds/${detail.roundId}/ticket`, persona: who('Ben') });
    expect(await call({ method: 'POST', path: '/demo/hardware-sign', headers: { authorization: `Bearer ${benTicket}` }, body: { roundId: detail.roundId } })).toMatchObject({ state: 'submitted' });
    expect((await be.handle({ method: 'POST', path: '/demo/hardware-sign', headers: { authorization: `Bearer ${benTicket}` }, body: { roundId: detail.roundId } })).status).toBe(401);
    await be.tick();
    expect((await call<{ state: string }>({ method: 'GET', path: `/v1/orgs/${orgId}/proposals/${p.proposalId}`, persona: who('Pam') })).state).toBe('CONFIRMED');
    expect((await be.chain.getAccount(world.supplier.address))!.balanceStroops).toBe(50_000_000n + 2_500_000_000n);

    // 6. The audit chain verifies.
    const audit = await call<{ records: { eventType: string }[]; verification: { ok: boolean; count: number } }>({ method: 'GET', path: `/v1/orgs/${orgId}/audit`, persona: who('Cy') });
    expect(audit.verification.ok).toBe(true);
    expect(audit.verification.count).toBeGreaterThan(8);
    // One record per registered key: the three seeded hardware keys and Ana's phone, once.
    expect(audit.records.filter((r) => r.eventType === 'signing_key.registered')).toHaveLength(4);
    expect((await call<{ progress: Record<string, unknown> }>({ method: 'GET', path: '/demo/world' })).progress).toMatchObject({ anaKey: true, vault: true, proposalState: 'CONFIRMED', anaSigned: true, signatures: 2 });
  }, 30_000);

  it('keeps the world and the fake chain across a reload (same database)', async () => {
    const { db, be } = await open();
    const world = be.world;
    const vaultlessBalance = (await be.chain.getAccount(world.supplier))!.balanceStroops;
    const again = await DemoBackend.open(db);
    expect(again.world).toEqual(world);
    expect((await again.chain.getAccount(world.supplier))!.balanceStroops).toBe(vaultlessBalance);
  }, 30_000);

  it('refuses requests without a persona or ticket, and unknown routes', async () => {
    const { be } = await open();
    expect((await be.handle({ method: 'GET', path: '/v1/me' })).status).toBe(401);
    expect((await be.handle({ method: 'GET', path: '/v1/me', persona: '00000000-0000-0000-0000-000000000000' })).status).toBe(401);
    expect((await be.handle({ method: 'GET', path: '/v1/nope', persona: be.world.personas[0]!.personId })).status).toBe(404);
  }, 30_000);

  it('like the API: owners and admins stop a payment from the console (never with a ticket), and the worker tick expires rounds past their time limit', async () => {
    const { db, be } = await open();
    const call = caller(be);
    const who = (n: string) => be.world.personas.find((p) => p.displayName === n)!.personId;
    const orgId = be.world.orgId;
    // A vault, as in the story (Ana's phone key, then Cy's create-vault flow).
    const phone = Keypair.random();
    await call({ method: 'POST', path: '/v1/signing-keys', persona: who('Ana'), body: { publicKey: phone.publicKey(), deviceClass: 'in_app', proof: sep53Sign(phone, keyRegistrationMessage(who('Ana'), phone.publicKey())) } });
    const members = (await call<{ personId: string; displayName: string; signingKeys: string[] }[]>({ method: 'GET', path: `/v1/orgs/${orgId}/members`, persona: who('Cy') }))
      .filter((m) => m.signingKeys.length)
      .map((m) => ({ personId: m.personId, publicKey: m.signingKeys[0]!, role: m.displayName === 'Cy' ? 'owner' : m.displayName === 'Safe' ? 'cold_backup' : 'approver' }));
    const { ticket: setup } = await call<{ ticket: string }>({ method: 'POST', path: `/v1/orgs/${orgId}/vaults/setup`, persona: who('Cy'), body: { purpose: 'operating', members } });
    const temp = Keypair.random();
    await call({ method: 'POST', path: '/v1/vault-setup/fund', headers: { authorization: `Bearer ${setup}` }, body: { publicKey: temp.publicKey() } });
    const built = await call<{ txXdr: string }>({ method: 'POST', path: '/v1/vault-setup/build', headers: { authorization: `Bearer ${setup}` }, body: {} });
    const setupTx = TransactionBuilder.fromXDR(built.txXdr, Networks.TESTNET) as Transaction;
    setupTx.sign(temp);
    await call({ method: 'POST', path: '/v1/vault-setup/submit', headers: { authorization: `Bearer ${setup}` }, body: { signedXdr: setupTx.toXDR() } });
    const [wallet] = await call<{ walletId: string }[]>({ method: 'GET', path: `/v1/orgs/${orgId}/wallets`, persona: who('Cy') });
    const pay = (idem: string) =>
      call<{ proposalId: string; roundId: string }>({ method: 'POST', path: `/v1/orgs/${orgId}/proposals`, persona: who('Pam'), headers: { 'Idempotency-Key': idem }, body: { walletId: wallet!.walletId, destination: be.world.supplier, asset: { code: 'XLM' }, amount: '1' } });
    const state = (proposalId: string) => call<{ state: string; roundState: string }>({ method: 'GET', path: `/v1/orgs/${orgId}/proposals/${proposalId}`, persona: who('Pam') });

    const p = await pay('demo-cancel-0001');
    const cancel = (req: Partial<DemoRequest>) => be.handle({ method: 'POST', path: `/v1/rounds/${p.roundId}/cancel`, body: { reason: 'duplicate' }, ...req });
    expect(await cancel({ persona: who('Ana') })).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } });
    const { ticket } = await call<{ ticket: string }>({ method: 'POST', path: `/v1/rounds/${p.roundId}/ticket`, persona: who('Cy') });
    expect(await cancel({ headers: { authorization: `Bearer ${ticket}` } })).toMatchObject({ status: 403, body: { error: { code: 'TICKET_SCOPE' } } });
    expect(await cancel({ persona: who('Cy') })).toMatchObject({ status: 200, body: { state: 'cancelled' } });
    expect(await state(p.proposalId)).toMatchObject({ state: 'CANCELLED', roundState: 'cancelled' });

    // The next payment's time limit passes (moved back by hand); the worker tick expires it.
    const q = await pay('demo-expire-0001');
    expect(await be.tick()).toEqual({ checked: 0, finished: 0 });
    await db.query(`UPDATE signing_rounds SET max_time = now() - interval '1 minute' WHERE id = $1`, [q.roundId]);
    expect(await be.tick()).toEqual({ checked: 1, finished: 1 });
    expect(await state(q.proposalId)).toMatchObject({ state: 'EXPIRED', roundState: 'expired' });
    const audit = await call<{ records: { eventType: string }[]; verification: { ok: boolean } }>({ method: 'GET', path: `/v1/orgs/${orgId}/audit`, persona: who('Cy') });
    expect(audit.verification.ok).toBe(true);
    expect(audit.records.map((r) => r.eventType)).toEqual(expect.arrayContaining(['round.cancelled', 'round.expired']));
  }, 30_000);
});

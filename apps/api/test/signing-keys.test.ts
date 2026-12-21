import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign, sep53Verify } from '@stellaros/kernel';
import { KernelService, ServiceError } from '../src/service.js';

const NOW = new Date('2026-10-10T12:00:00.000Z');

let raw: Db;
let svc: KernelService;
/** Org ids in the order the audit writer locked them (appendAudit's first query). */
let auditLocks: string[];
/** When set, the audit insert for this org fails (to prove the registration rolls back). */
let failAuditFor: string | null;
let acme: string;
let beta: string;
const people: Record<string, string> = {};

/** Pass-through Db that watches the audit writer, and can make one audit insert fail. */
const watched = (d: Db): Db => ({
  query: async <T>(sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM orgs WHERE id = $1 FOR NO KEY UPDATE')) auditLocks.push(params[0] as string);
    if (sql.startsWith('INSERT INTO audit_records') && params[0] === failAuditFor) throw new Error('audit write failed');
    return d.query<T>(sql, params);
  },
  tx: (fn) => d.tx((t) => fn(watched(t))),
  close: () => d.close(),
});

beforeEach(async () => {
  raw = await createPgliteDb();
  await migrate(raw);
  svc = new KernelService({ db: watched(raw), chain: new FakeChainAccess('testnet'), now: () => NOW });
  auditLocks = [];
  failAuditFor = null;
  const a = await svc.bootstrapOrg({ name: 'Acme', members: [{ displayName: 'ana', role: 'approver', email: 'ana@acme.test' }, { displayName: 'cy', role: 'owner' }, { displayName: 'ben', role: 'approver' }] });
  acme = a.orgId;
  for (const m of a.members) people[m.displayName] = m.personId;
  // Ana also belongs to a second org.
  const b = await svc.bootstrapOrg({ name: 'Beta', members: [{ displayName: 'bo', role: 'owner' }] });
  beta = b.orgId;
  people.bo = b.members[0]!.personId;
  await svc.inviteMember({ orgId: beta, actor: people.bo, email: 'ana@acme.test', displayName: 'ana', role: 'approver' });
  auditLocks = [];
});

const register = (person: string, k: Keypair, extra: { deviceClass?: 'in_app' | 'ledger' } = {}) =>
  svc.registerSigningKey({ personId: people[person]!, publicKey: k.publicKey(), deviceClass: extra.deviceClass ?? 'in_app', proof: sep53Sign(k, keyRegistrationMessage(people[person]!, k.publicKey())) });
const keyRow = async (k: Keypair) => (await raw.query<{ person_id: string; device_class: string }>('SELECT person_id, device_class FROM signing_keys WHERE public_key = $1', [k.publicKey()])).rows[0];
const registered = async (orgId: string) => (await readChain(raw, orgId)).filter((r) => r.eventType === 'signing_key.registered');
const auditCount = async () => Number((await raw.query<{ n: string }>('SELECT count(*)::text AS n FROM audit_records')).rows[0]!.n);

describe('signing-key registration', () => {
  it('a new key: stored, with a re-verifiable record in every org of the person, in org-id order', async () => {
    // Ana joins a third org last whose id sorts first, so join order and id order differ.
    const first = '00000000-0000-4000-8000-000000000000';
    await raw.query('INSERT INTO orgs (id, name, network) VALUES ($1, $2, $3)', [first, 'Zero', 'testnet']);
    await raw.query('INSERT INTO memberships (org_id, person_id, role) VALUES ($1, $2, $3)', [first, people.ana, 'approver']);
    const k = Keypair.random();
    expect(await register('ana', k)).toEqual({ status: 'registered' });
    expect(await keyRow(k)).toEqual({ person_id: people.ana, device_class: 'in_app' });
    expect(auditLocks).toEqual([first, ...[acme, beta].sort()]);
    // The row keeps how and when it was registered, and what was signed.
    const row = (await raw.query<{ registered_via: string; created_at: Date; message: string; proof: string; declared_hardware: boolean }>('SELECT registered_via, created_at, message, proof, declared_hardware FROM signing_keys WHERE public_key = $1', [k.publicKey()])).rows[0]!;
    expect(row).toMatchObject({ registered_via: 'development', message: keyRegistrationMessage(people.ana!, k.publicKey()), declared_hardware: false });
    expect(new Date(row.created_at).toISOString()).toBe(NOW.toISOString());
    expect(sep53Verify(k.publicKey(), row.message, row.proof)).toBe(true);

    for (const orgId of [first, acme, beta]) {
      const [rec] = await registered(orgId);
      expect(rec).toMatchObject({ subjectRef: `signing_key:${k.publicKey()}`, actor: `person:${people.ana}`, at: NOW.toISOString() });
      expect(rec!.payload).toEqual({
        publicKey: k.publicKey(),
        deviceClass: 'in_app',
        declared: false,
        signerRole: null,
        registeredVia: 'development',
        method: null,
        message: keyRegistrationMessage(people.ana!, k.publicKey()),
        proof: expect.any(String),
      });
      // Anyone holding the export can check the proof again: the key signed exactly this message.
      const p = rec!.payload as { publicKey: string; message: string; proof: string };
      expect(sep53Verify(p.publicKey, p.message, p.proof)).toBe(true);
      expect(verifyChain(await readChain(raw, orgId)).ok).toBe(true);
    }
  });

  it('the same person registering the same key again: already_registered, nothing changes, no new record', async () => {
    const k = Keypair.random();
    await register('ana', k);
    const before = await auditCount();
    expect(await register('ana', k, { deviceClass: 'ledger' })).toEqual({ status: 'already_registered' });
    expect(await keyRow(k)).toEqual({ person_id: people.ana, device_class: 'in_app' });
    expect(await auditCount()).toBe(before);
  });

  it("someone else's key: KEY_TAKEN (409), and nothing changes", async () => {
    const k = Keypair.random();
    await register('ana', k);
    const before = await auditCount();
    const e = await register('ben', k).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ServiceError);
    expect(e).toMatchObject({ code: 'KEY_TAKEN', status: 409 });
    expect(await keyRow(k)).toEqual({ person_id: people.ana, device_class: 'in_app' });
    expect(await auditCount()).toBe(before);
  });

  it('two people registering the same new key at once: one gets it, the other KEY_TAKEN', async () => {
    const k = Keypair.random();
    const results = await Promise.allSettled([register('ana', k), register('ben', k)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'KEY_TAKEN' } });
    const owner = (await keyRow(k))!.person_id;
    expect((await registered(acme)).map((r) => r.actor)).toEqual([`person:${owner}`]);
  });

  it('a bad proof, a bad key, or a person in no org: refused, nothing written', async () => {
    const k = Keypair.random();
    const before = await auditCount();
    await expect(svc.registerSigningKey({ personId: people.ana!, publicKey: k.publicKey(), deviceClass: 'ledger', proof: sep53Sign(k, keyRegistrationMessage(people.ben!, k.publicKey())) })).rejects.toMatchObject({ code: 'BAD_PROOF', status: 400 });
    await expect(svc.registerSigningKey({ personId: people.ana!, publicKey: 'GNOTAKEY', deviceClass: 'ledger', proof: sep53Sign(k, 'x') })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    const loner = randomUUID();
    await raw.query('INSERT INTO persons (id, display_name) VALUES ($1, $2)', [loner, 'loner']);
    await expect(svc.registerSigningKey({ personId: loner, publicKey: k.publicKey(), deviceClass: 'in_app', proof: sep53Sign(k, keyRegistrationMessage(loner, k.publicKey())) })).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
    expect(await keyRow(k)).toBeUndefined();
    expect(await auditCount()).toBe(before);
  });

  it('if an audit record cannot be written, the key is not stored either (one transaction)', async () => {
    const k = Keypair.random();
    failAuditFor = [acme, beta].sort()[1]!; // the second org: the first org's record was already written
    await expect(register('ana', k)).rejects.toThrow('audit write failed');
    expect(await keyRow(k)).toBeUndefined();
    expect(await registered(acme)).toEqual([]);
    expect(await registered(beta)).toEqual([]);
    failAuditFor = null;
    expect(await register('ana', k)).toEqual({ status: 'registered' });
  });
});

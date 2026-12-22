import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { KernelService } from '../src/service.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const payee = kp(8);
let app: FastifyInstance;
let db: Db;

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  const chain = new FakeChainAccess('testnet');
  chain.addAccount({
    address: vault.publicKey(),
    sequence: 100n,
    balanceStroops: 500_000_000n,
    masterWeight: 0,
    thresholds: { low: 4, medium: 4, high: 8 },
    signers: [2, 3, 5, 6, 7].map((n, i) => ({ key: kp(n).publicKey(), weight: i < 2 ? 2 : 3, kind: 'ed25519' as const })),
  });
  chain.addAccount({ address: payee.publicKey(), sequence: 1n, balanceStroops: 0n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
  app = buildApp(new KernelService({ db, chain, now: () => new Date('2026-10-10T12:00:00Z') }), { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.close();
});

describe('HTTP API v1', () => {
  it('runs the full payment flow over HTTP', async () => {
    const org = await app.inject({
      method: 'POST',
      url: '/v1/dev/orgs',
      payload: {
        name: 'Acme',
        members: [
          { displayName: 'ana', role: 'approver' },
          { displayName: 'ben', role: 'approver' },
          { displayName: 'cy', role: 'owner' },
          { displayName: 'dee', role: 'admin' },
          { displayName: 'safe', role: 'admin' },
        ],
      },
    });
    expect(org.statusCode).toBe(201);
    const { orgId, members } = org.json() as { orgId: string; members: { personId: string; displayName: string }[] };
    const person = (name: string) => members.find((m) => m.displayName === name)!.personId;
    const keyOf: Record<string, Keypair> = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };

    for (const [name, k] of Object.entries(keyOf)) {
      const r = await app.inject({
        method: 'POST',
        url: '/v1/signing-keys',
        headers: { 'x-dev-person': person(name) },
        payload: {
          publicKey: k.publicKey(),
          deviceClass: name === 'ana' ? 'in_app' : 'ledger',
          ...(name === 'safe' ? { signerRole: 'cold_backup', deviceClass: 'hardware_other' } : {}),
          proof: sep53Sign(k, keyRegistrationMessage(person(name), k.publicKey())),
        },
      });
      expect(r.statusCode).toBe(201);
    }

    const imp = await app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/wallets/import`, headers: { 'x-dev-person': person('cy') }, payload: { address: vault.publicKey(), purpose: 'operating' } });
    expect(imp.statusCode).toBe(201);
    const { walletId, status } = imp.json() as { walletId: string; status: string };
    expect(status).toBe('active');

    const noKey = await app.inject({ method: 'POST', url: `/v1/orgs/${orgId}/proposals`, headers: { 'x-dev-person': person('cy') }, payload: { walletId, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '3' } });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const prop = await app.inject({
      method: 'POST',
      url: `/v1/orgs/${orgId}/proposals`,
      headers: { 'x-dev-person': person('cy'), 'idempotency-key': 'invoice-0042-run' },
      payload: { walletId, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '3', memo: 'INV-42' },
    });
    expect(prop.statusCode).toBe(201);
    const { roundId } = prop.json() as { roundId: string };

    const round = (await app.inject({ method: 'GET', url: `/v1/rounds/${roundId}`, headers: { 'x-dev-person': person('ana') } })).json() as { txXdr: string };
    const tx = () => TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction;
    for (const name of ['ana', 'dee']) {
      const r = await app.inject({
        method: 'POST',
        url: `/v1/rounds/${roundId}/signatures`,
        headers: { 'x-dev-person': person(name) },
        payload: { publicKey: keyOf[name]!.publicKey(), signature: tx().getKeypairSignature(keyOf[name]!) },
      });
      expect(r.statusCode).toBe(200);
    }
    const conf = await app.inject({ method: 'POST', url: `/v1/rounds/${roundId}/confirm`, headers: { 'x-dev-person': person('cy') } });
    expect(conf.json()).toEqual({ state: 'confirmed' });

    const audit = (await app.inject({ method: 'GET', url: `/v1/orgs/${orgId}/audit`, headers: { 'x-dev-person': person('cy') } })).json() as { verification: { ok: boolean } };
    expect(audit.verification.ok).toBe(true);
  });

  it('requires authentication and validates input shape', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/v1/rounds/00000000-0000-0000-0000-000000000000' });
    expect(unauth.statusCode).toBe(401);
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/orgs/00000000-0000-0000-0000-000000000000/proposals',
      headers: { 'x-dev-person': '00000000-0000-0000-0000-000000000000', 'idempotency-key': 'abcdefgh' },
      payload: { walletId: 'nope', destination: 'x', asset: {}, amount: '-1' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers['cache-control']).toBe('no-store');
  });

  it('POST /v1/signing-keys: 201 for a new key, 200 when registered again, 409 KEY_TAKEN for someone else', async () => {
    const org = await app.inject({ method: 'POST', url: '/v1/dev/orgs', payload: { name: 'Keys Co', members: [{ displayName: 'eve', role: 'approver' }, { displayName: 'fay', role: 'approver' }] } });
    const { members } = org.json() as { members: { personId: string; displayName: string }[] };
    const person = (name: string) => members.find((m) => m.displayName === name)!.personId;
    const k = Keypair.random();
    const register = (name: string) =>
      app.inject({ method: 'POST', url: '/v1/signing-keys', headers: { 'x-dev-person': person(name) }, payload: { publicKey: k.publicKey(), deviceClass: 'in_app', proof: sep53Sign(k, keyRegistrationMessage(person(name), k.publicKey())) } });

    const first = await register('eve');
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ publicKey: k.publicKey(), status: 'registered' });
    const again = await register('eve');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ publicKey: k.publicKey(), status: 'already_registered' });
    const taken = await register('fay');
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('KEY_TAKEN');
  });

  it('refuses development auth in production', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => buildApp({} as KernelService, { devAuth: true })).toThrow(/production/);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

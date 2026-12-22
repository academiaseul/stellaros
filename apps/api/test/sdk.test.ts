/**
 * The TypeScript client (packages/sdk) against the real server code, wired as in production. No
 * network: the client's `fetch` is the server's own request handler. This is where the client's
 * hand-written types, paths and checks are held to what the server really does.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { STATES, TERMINAL, keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { FINAL_STATES, StellarOS, StellarOSApiError, verifyAuditChain, verifyWebhook, type AuditRecord, type AuditTrail, type Explanation, type OperationExplanation, type Proposal, type ProposalSummary, type ProposedPayment, type Vault, type VaultSigner, type WebhookEvent } from '@stellaros/sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ApiKeyService } from '../src/api-keys.js';
import { AuthService, ConsoleMailer } from '../src/auth.js';
import { KernelService } from '../src/service.js';
import { WEBHOOK_EVENTS, WebhookService, signWebhook } from '../src/webhooks.js';

const CONSOLE = 'https://console.test';
const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const vaultB = kp(9);
const payee = kp(8);
const keys = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };

let db: Db;
let chain: FakeChainAccess;
let now: Date;
let app: FastifyInstance;
let svc: KernelService;
let auth: AuthService;
let mailer: ConsoleMailer;
let hooks: WebhookService;
let org: string;
let other: string;
let wallet: string;
let walletB: string;
const people: Record<string, string> = {};
let delivered: { headers: Record<string, string>; body: string }[];
/** Every request the client made, and a hook to change an answer on its way back (a lying server). */
let requests: { method: string; path: string; headers: Record<string, string> }[];
let rewrite: (path: string, body: string) => string;

/** The client's fetch: straight into the server's request handler. */
const viaApp = (async (url: string, init: RequestInit & { headers: Record<string, string> }) => {
  const u = new URL(url);
  requests.push({ method: init.method!, path: u.pathname, headers: init.headers });
  const r = await app.inject({ method: init.method as 'GET' | 'POST', url: u.pathname + u.search, headers: init.headers, ...(init.body !== undefined ? { payload: init.body as string } : {}) });
  return new Response(rewrite(u.pathname, r.body), { status: r.statusCode, headers: { 'content-type': String(r.headers['content-type'] ?? ''), ...(r.headers['retry-after'] ? { 'retry-after': String(r.headers['retry-after']) } : {}) } });
}) as unknown as typeof fetch;

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  now = new Date('2026-12-22T12:00:00.000Z');
  delivered = [];
  requests = [];
  rewrite = (_path, body) => body;
  chain = new FakeChainAccess('testnet');
  for (const v of [vault, vaultB])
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
  hooks = new WebhookService(db, svc, {
    signingKey: 'sdk-test-webhook-signing-key-0123456789',
    now: () => now,
    transport: async (req) => {
      delivered.push({ headers: req.headers, body: req.body });
      return { status: 200 };
    },
  });
  app = buildApp(svc, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: true, apiKeys: new ApiKeyService(db, svc, { now: () => now }), webhooks: hooks });

  const acme = await svc.bootstrapOrg({
    name: 'Acme',
    members: [['ana', 'approver'], ['ben', 'approver'], ['cy', 'owner'], ['dee', 'admin'], ['safe', 'admin'], ['pam', 'preparer']].map(([n, role]) => ({ displayName: n!, role: role as never, email: `${n}@acme.test` })),
  });
  org = acme.orgId;
  for (const m of acme.members) people[m.displayName] = m.personId;
  for (const [name, k] of Object.entries(keys))
    await svc.registerSigningKey({
      personId: people[name]!,
      publicKey: k.publicKey(),
      deviceClass: name === 'ana' ? 'in_app' : name === 'safe' ? 'hardware_other' : 'ledger',
      ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
      proof: sep53Sign(k, keyRegistrationMessage(people[name]!, k.publicKey())),
    });
  wallet = (await svc.importVault({ orgId: org, actor: people.cy!, address: vault.publicKey(), purpose: 'operating' })).walletId;
  walletB = (await svc.importVault({ orgId: org, actor: people.cy!, address: vaultB.publicKey(), purpose: 'reserve' })).walletId;
  const beta = await svc.bootstrapOrg({ name: 'Beta', members: [{ displayName: 'bo', role: 'owner', email: 'bo@beta.test' }] });
  other = beta.orgId;
});
afterEach(async () => {
  await app.close();
  await db.close();
});

async function login(email: string): Promise<string> {
  await app.inject({ method: 'POST', url: '/v1/auth/magic-link', payload: { email } });
  await auth.settled();
  const token = mailer.sent.at(-1)!.link.split('#token=')[1]!;
  const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: CONSOLE }, payload: { token } });
  return (r.headers['set-cookie'] as string).split(';')[0]!;
}
async function apiKey(body: Record<string, unknown> = { name: 'billing', scopes: ['propose', 'read'] }): Promise<{ id: string; key: string; prefix: string }> {
  const r = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys`, headers: { cookie: await login('cy@acme.test'), origin: CONSOLE }, payload: body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}
const sdk = (key: string, orgId = org) => new StellarOS({ baseUrl: 'https://api.test', apiKey: key, orgId, fetch: viaApp, maxRetries: 0 });
const payment = (idempotencyKey = 'invoice-1042') => ({ walletId: wallet, destination: payee.publicKey(), asset: { code: 'XLM' } as const, amount: '12.5', memo: 'INV-1042', idempotencyKey });
/** Two approvers sign on "their own devices" (here: directly in the service), then the worker confirms. */
async function approve(roundId: string) {
  const round = await svc.getRound(people.ana!, roundId);
  for (const who of ['ana', 'ben'] as const)
    await svc.addSignature({ actor: people[who]!, roundId, publicKey: keys[who].publicKey(), signature: (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(keys[who]) });
  await svc.confirmPending();
}

describe('a payment from proposal to confirmation', () => {
  it('proposes, reads the explanation, repeats safely, waits while people sign, and ends confirmed', async () => {
    const { key } = await apiKey();
    const stellaros = sdk(key);

    const vaults = await stellaros.vaults.list();
    expect(vaults.map((v) => v.walletId).sort()).toEqual([wallet, walletB].sort());
    const from = vaults.find((v) => v.walletId === wallet)!;
    expect(from).toMatchObject({ address: vault.publicKey(), status: 'active', purpose: 'operating', thresholds: { low: 4, medium: 4, high: 8 } });
    expect(from.signers).toHaveLength(5);

    const proposed = await stellaros.payments.propose(payment());
    expect(proposed.state).toBe('SIGNING');
    expect(proposed.roundId).toMatch(/^[0-9a-f-]{36}$/);
    expect(proposed.explanationHash).toMatch(/^[0-9a-f]{64}$/);
    // The explanation is what the typed fields say it is: one sentence per operation, exact amount and destination.
    expect(proposed.explanation.completeness).toBe('full');
    expect(proposed.explanation.network).toBe('testnet');
    expect(proposed.explanation.operations).toHaveLength(1);
    expect(proposed.explanation.operations[0]!.summary).toContain('12.5');
    expect(proposed.explanation.operations[0]!.summary).toContain(payee.publicKey());
    expect(Array.isArray(proposed.explanation.warnings)).toBe(true);

    // The same idempotency key again: the same proposal, no second payment.
    const again = await stellaros.payments.propose(payment());
    expect(again.proposalId).toBe(proposed.proposalId);
    expect(again.roundState).toBe('open');
    expect(await stellaros.payments.list()).toHaveLength(1);

    const listed = (await stellaros.payments.list())[0]!;
    expect(listed).toMatchObject({ proposalId: proposed.proposalId, state: 'SIGNING', walletId: wallet, vault: vault.publicKey(), amount: '12.5', asset: 'XLM', destination: payee.publicKey(), memo: 'INV-1042', roundId: proposed.roundId, roundState: 'open', signatures: 0 });
    expect(typeof listed.amount).toBe('string'); // money is never a number

    const seen: string[] = [];
    let signing: Promise<void> | undefined;
    const done = await stellaros.payments.waitUntilFinal(proposed.proposalId, {
      intervalMs: 500,
      timeoutMs: 20_000,
      onChange: (p) => {
        seen.push(p.state);
        signing ??= approve(proposed.roundId!); // the approvers act while the client waits
      },
    });
    await signing;
    expect(done).toMatchObject({ proposalId: proposed.proposalId, state: 'CONFIRMED', roundState: 'confirmed' });
    expect(seen[0]).toBe('SIGNING');
    expect(seen.at(-1)).toBe('CONFIRMED');
    expect((await chain.getAccount(payee.publicKey()))?.balanceStroops).toBe(125_000_000n);

    // The key signed nothing: the two signatures are the approvers'.
    const sigs = (await db.query<{ public_key: string }>('SELECT public_key FROM signatures')).rows.map((r) => r.public_key).sort();
    expect(sigs).toEqual([keys.ana.publicKey(), keys.ben.publicKey()].sort());
  });

  it('every answer has exactly the fields the client’s types name', async () => {
    // Each list is tied to its interface by the compiler: a field added to, removed from or renamed
    // in types.ts without the same change here does not compile, and then the real answer decides.
    const names = <T>() => <const L extends Record<keyof T, 1>>(list: L & Record<Exclude<keyof L, keyof T>, never>) => Object.keys(list).sort();
    const PROPOSED = names<ProposedPayment>()({ proposalId: 1, state: 1, explanation: 1, explanationHash: 1, roundId: 1, roundState: 1 });
    const PROPOSAL = names<Proposal>()({ proposalId: 1, state: 1, explanation: 1, explanationHash: 1, roundId: 1, roundState: 1 });
    const SUMMARY = names<ProposalSummary>()({ proposalId: 1, state: 1, createdAt: 1, walletId: 1, vault: 1, amount: 1, asset: 1, destination: 1, memo: 1, roundId: 1, roundState: 1, signatures: 1, needsMe: 1 });
    const VAULT = names<Vault>()({ walletId: 1, purpose: 1, address: 1, status: 1, importedStatus: 1, thresholds: 1, signers: 1, ledger: 1, findings: 1, unknownKeys: 1, reliesOnDeclared: 1 });
    const SIGNER = names<VaultSigner>()({ key: 1, weight: 1, displayName: 1, deviceClass: 1, declared: 1 });
    const TRAIL = names<AuditTrail>()({ records: 1, verification: 1 });
    const RECORD = names<AuditRecord>()({ orgId: 1, seq: 1, prevHash: 1, hash: 1, eventType: 1, subjectRef: 1, actor: 1, payload: 1, at: 1 });
    const EXPLANATION = names<Explanation>()({ version: 1, network: 1, txHash: 1, operations: 1, warnings: 1, completeness: 1 });
    const OPERATION = names<OperationExplanation>()({ index: 1, type: 1, summary: 1, fields: 1, fullyExplained: 1 });
    const EVENT = names<WebhookEvent>()({ id: 1, type: 1, createdAt: 1, orgId: 1, audit: 1, actor: 1, data: 1 });
    const EVENT_DATA = names<Required<WebhookEvent['data']>>()({ proposalId: 1, roundId: 1, proposalState: 1, txHash: 1, ledger: 1, code: 1, publicKey: 1, outcome: 1 });

    const { key } = await apiKey();
    const stellaros = sdk(key);
    const fields = (o: object) => Object.keys(o).sort();
    const proposed = await stellaros.payments.propose(payment());
    expect(fields(proposed)).toEqual(PROPOSED.filter((f) => f !== 'roundState')); // roundState comes only on a repeat
    expect(fields(await stellaros.payments.propose(payment()))).toEqual(PROPOSED);
    expect(fields(await stellaros.payments.get(proposed.proposalId))).toEqual(PROPOSAL);
    expect(fields((await stellaros.payments.list())[0]!)).toEqual(SUMMARY);
    const v = (await stellaros.vaults.list())[0]!;
    expect(fields(v)).toEqual(VAULT);
    expect(fields(v.signers[0]!)).toEqual(SIGNER);
    const trail = await stellaros.audit.read();
    expect(fields(trail)).toEqual(TRAIL);
    expect(fields(trail.records[0]!)).toEqual(RECORD);
    // The explanation comes from the open-source Explainer, which may add fields: the typed ones must be there.
    for (const k of EXPLANATION) expect(proposed.explanation, k).toHaveProperty(k);
    for (const k of OPERATION) expect(proposed.explanation.operations[0], k).toHaveProperty(k);

    // Webhook events, from real deliveries of a whole payment.
    const endpoint = await hooks.create({ orgId: org, actor: people.cy!, url: 'https://hooks.acme-pay.com/in' });
    await approve(proposed.roundId!);
    for (let i = 0; i < 5; i++) await hooks.tick();
    expect(delivered.length).toBeGreaterThanOrEqual(4);
    const dataSeen = new Set<string>();
    for (const d of delivered) {
      const e = verifyWebhook({ secret: endpoint.secret, signature: d.headers['stellaros-signature'], body: d.body, now });
      expect(fields(e)).toEqual(EVENT);
      for (const k of Object.keys(e.data)) {
        expect(EVENT_DATA, `${e.type}.data.${k}`).toContain(k);
        dataSeen.add(k);
      }
    }
    expect([...dataSeen].sort()).toEqual(expect.arrayContaining(['proposalId', 'proposalState', 'publicKey', 'roundId', 'txHash']));
    const description = await stellaros.openapi();
    expect(description.openapi).toMatch(/^3\.1/);
  });

  it('calls only routes the reference documents as open to an API key, and knows the same final states as the kernel', async () => {
    const { key } = await apiKey();
    const stellaros = sdk(key);
    const p = await stellaros.payments.propose(payment());
    await stellaros.payments.get(p.proposalId);
    await stellaros.payments.list();
    await stellaros.vaults.list();
    await stellaros.audit.read();
    await stellaros.audit.verify();
    const doc = JSON.parse(readFileSync(new URL('../../../docs/openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, { security?: Record<string, unknown>[] }>> };
    const template = (path: string) => Object.keys(doc.paths).find((t) => new RegExp(`^${t.replace(/\{[^}]+\}/g, '[0-9a-f-]{36}')}$`).test(path));
    expect(requests.length).toBeGreaterThanOrEqual(6);
    for (const r of requests) {
      const t = template(r.path);
      expect(t, `${r.method} ${r.path}`).toBeDefined();
      const op = doc.paths[t!]![r.method.toLowerCase()];
      expect(op, `${r.method} ${t}`).toBeDefined();
      expect(op!.security!.some((s) => 'apiKey' in s), `${r.method} ${t} takes an API key`).toBe(true);
      expect(r.headers.authorization).toBe(`Bearer ${key}`);
    }
    expect([...FINAL_STATES].sort()).toEqual([...TERMINAL].sort());
    for (const s of FINAL_STATES) expect(STATES as readonly string[]).toContain(s);
  });
});

describe('errors come back as the server’s own codes', () => {
  it('what a key may not do, what does not exist, and what the server refuses', async () => {
    const full = sdk((await apiKey()).key);
    const readOnly = sdk((await apiKey({ name: 'reports', scopes: ['read'] })).key);
    const limited = sdk((await apiKey({ name: 'one vault', scopes: ['propose', 'read'], walletIds: [walletB] })).key);
    const code = async (p: Promise<unknown>) => {
      const e = await p.catch((x) => x);
      expect(e).toBeInstanceOf(StellarOSApiError);
      return `${(e as StellarOSApiError).status} ${(e as StellarOSApiError).code}`;
    };
    expect(await code(readOnly.payments.propose(payment()))).toBe('403 API_KEY_SCOPE');
    expect(await code(limited.payments.propose(payment()))).toBe('403 API_KEY_SCOPE'); // another vault than the key's
    expect(await code(limited.audit.read())).toBe('403 API_KEY_SCOPE');
    expect(await code(limited.audit.verify())).toBe('403 API_KEY_SCOPE');
    expect((await limited.vaults.list()).map((v) => v.walletId)).toEqual([walletB]);
    expect(await code(full.payments.get('00000000-0000-4000-8000-000000000000'))).toBe('404 NOT_FOUND');
    expect(await code(full.payments.propose({ ...payment('invoice-2000'), destination: `G${'A'.repeat(55)}` }))).toMatch(/^4\d\d [A-Z_]+$/);
    expect(await code(full.payments.propose({ ...payment('invoice-2001'), amount: '0.00000001' }))).toMatch(/^400 AMOUNT_/); // more decimals than the asset has
    // A key belongs to one organisation: used with another's id it is refused.
    expect(await code(sdk((await apiKey()).key, other).payments.list())).toMatch(/^40[13] /);
    expect(await code(sdk(`sos_test_00000000_${'x'.repeat(43)}`).payments.list())).toBe('401 UNAUTHENTICATED');
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(0);
  });

  it('over the limit the server says how long to wait, and a wait in progress survives it', async () => {
    const stellaros = sdk((await apiKey()).key);
    const p = await stellaros.payments.propose(payment());
    let last: unknown;
    for (let i = 0; i < 125; i++) last = await stellaros.payments.list().catch((e) => e);
    expect(last).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    const raw = await app.inject({ method: 'GET', url: `/v1/orgs/${org}/proposals`, headers: requests.at(-1)!.headers });
    expect(raw.statusCode).toBe(429);
    expect(Number(raw.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(raw.headers['retry-after'])).toBeLessThanOrEqual(60);
    // A wait that meets the limit carries on, and ends when the payment does.
    let signing: Promise<void> | undefined;
    const waiting = stellaros.payments.waitUntilFinal(p.proposalId, { intervalMs: 500, timeoutMs: 20_000 });
    await new Promise((r) => setTimeout(r, 700));
    now = new Date(now.getTime() + 60_000); // the next minute begins
    signing = approve(p.roundId!);
    expect((await waiting).state).toBe('CONFIRMED');
    await signing;
  });

  it('the same proposal sent twice at the same moment is one proposal, and both answers name it', async () => {
    const stellaros = sdk((await apiKey()).key);
    // Hold both requests at the chain read, after each has looked for an earlier proposal and found
    // none: the case of a client that timed out and sent again while the first was still running.
    const read = chain.getAccount.bind(chain);
    let held: (() => void)[] | null = [];
    chain.getAccount = async (address) => {
      if (held) {
        const queue = held;
        await new Promise<void>((go) => {
          queue.push(go);
          if (queue.length === 2) {
            held = null;
            for (const f of queue) f();
          }
        });
      }
      return read(address);
    };
    const [a, b] = await Promise.all([stellaros.payments.propose(payment()), stellaros.payments.propose(payment())]);
    expect(held).toBeNull(); // both really were in flight together
    expect(a.proposalId).toBe(b.proposalId);
    expect((await db.query('SELECT 1 FROM proposals')).rows).toHaveLength(1);
    expect((await db.query('SELECT 1 FROM signing_rounds')).rows).toHaveLength(1);
  });

  it('a revoked key stops working at once', async () => {
    const k = await apiKey();
    const stellaros = sdk(k.key);
    await stellaros.payments.list();
    const r = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/api-keys/${k.id}/revoke`, headers: { cookie: await login('cy@acme.test'), origin: CONSOLE } });
    expect(r.statusCode, r.body).toBe(200);
    await expect(stellaros.payments.list()).rejects.toMatchObject({ status: 401 });
  });
});

describe('the audit log, checked on the caller’s machine', () => {
  it('agrees with the server’s own verifier on a real chain', async () => {
    const stellaros = sdk((await apiKey()).key);
    const p = await stellaros.payments.propose(payment());
    await approve(p.roundId!);
    const { check, records } = await stellaros.audit.verify();
    const servers = verifyChain(await readChain(db, org));
    expect(check).toEqual(servers);
    expect(check).toMatchObject({ ok: true, count: records.length });
    expect(records.map((r) => r.eventType)).toEqual(expect.arrayContaining(['proposal.created', 'round.opened', 'signature.added', 'transaction.confirmed']));
    expect(records.find((r) => r.eventType === 'proposal.created')!.actor).toMatch(/^apikey:[0-9a-f]{8}$/);
    // Record by record, on a chain with every kind of payload the server writes.
    for (let n = 1; n <= records.length; n++) expect(verifyAuditChain(records.slice(0, n))).toEqual(verifyChain(records.slice(0, n)));
  });

  it('catches a server that changed, dropped or rewrote records while still saying its chain verifies', async () => {
    const stellaros = sdk((await apiKey()).key);
    await stellaros.payments.propose(payment());
    const first = await stellaros.audit.verify();
    expect(first.check.ok).toBe(true);
    if (!first.check.ok) return;
    const lie = (change: (t: AuditTrail) => void) => {
      rewrite = (path, body) => {
        if (!path.endsWith('/audit')) return body;
        const t = JSON.parse(body) as AuditTrail;
        change(t);
        return JSON.stringify({ ...t, verification: { ok: true, count: t.records.length, head: t.records.at(-1)?.hash } }); // the server insists all is well
      };
    };
    lie((t) => void (t.records.find((r) => r.eventType === 'proposal.created')!.actor = 'person:someone-else'));
    expect((await stellaros.audit.read()).verification.ok).toBe(true); // the server's word
    expect((await stellaros.audit.verify()).check).toMatchObject({ ok: false, reason: expect.stringMatching(/altered/) });
    lie((t) => void t.records.splice(2, 1));
    expect((await stellaros.audit.verify()).check).toMatchObject({ ok: false, reason: expect.stringMatching(/missing/) });
    lie((t) => void t.records.pop()); // the newest record withheld: consistent on its own...
    expect((await stellaros.audit.verify()).check.ok).toBe(true);
    expect((await stellaros.audit.verify({ after: first.check })).check).toMatchObject({ ok: false, reason: expect.stringMatching(/shorter/) }); // ...but not against what was seen before
    lie((t) => void t.records.forEach((r) => (r.orgId = other)));
    expect((await stellaros.audit.verify()).check).toMatchObject({ ok: false, reason: expect.stringMatching(/another organisation/) });
    rewrite = (_p, body) => body;
    await stellaros.payments.propose({ ...payment('invoice-1043'), walletId: walletB });
    expect((await stellaros.audit.verify({ after: first.check })).check).toMatchObject({ ok: true }); // an honest chain that grew
  });
});

describe('webhooks sent by the server, checked by the client', () => {
  it('accepts every real delivery with the address’s secret and nothing else', async () => {
    const endpoint = await hooks.create({ orgId: org, actor: people.cy!, url: 'https://hooks.acme-pay.com/in' });
    const stellaros = sdk((await apiKey()).key);
    const p = await stellaros.payments.propose(payment());
    await approve(p.roundId!);
    await hooks.test(org, people.cy!, endpoint.id);
    for (let i = 0; i < 5; i++) await hooks.tick();
    expect(delivered.length).toBeGreaterThanOrEqual(7);
    const events = delivered.map((d) => verifyWebhook({ secret: endpoint.secret, signature: d.headers['stellaros-signature'], body: d.body, now }));
    expect(events.map((e) => e.type)).toEqual(['proposal.created', 'round.opened', 'signature.added', 'signature.added', 'round.submitted', 'transaction.confirmed', 'webhook.test']);
    for (const e of events) {
      expect([...WEBHOOK_EVENTS, 'webhook.test']).toContain(e.type);
      expect(e.orgId).toBe(org);
      if (e.type !== 'webhook.test') expect(e.data.proposalId).toBe(p.proposalId);
    }
    expect(events.at(-1)!.audit).toBeNull();
    // The event points at the payment; the truth is read back through the API.
    const confirmed = events.find((e) => e.type === 'transaction.confirmed')!;
    expect((await stellaros.payments.get(confirmed.data.proposalId!)).state).toBe('CONFIRMED');
    // And at its audit record, which the client can find in a chain it verified itself.
    const { records, check } = await stellaros.audit.verify();
    expect(check.ok).toBe(true);
    expect(records.find((r) => r.seq === confirmed.audit!.seq)).toMatchObject({ hash: confirmed.audit!.hash, eventType: 'transaction.confirmed' });

    const d = delivered[0]!;
    const otherEndpoint = await hooks.create({ orgId: org, actor: people.cy!, url: 'https://hooks.acme-pay.com/two' });
    expect(() => verifyWebhook({ secret: otherEndpoint.secret, signature: d.headers['stellaros-signature'], body: d.body, now })).toThrow(/does not match/);
    expect(() => verifyWebhook({ secret: endpoint.secret, signature: d.headers['stellaros-signature'], body: `${d.body} `, now })).toThrow(/does not match/);
    expect(() => verifyWebhook({ secret: endpoint.secret, signature: d.headers['stellaros-signature'], body: d.body, now: new Date(now.getTime() + 10 * 60_000) })).toThrow(/seconds old/);
    // The server's signing function and the client's check are the same rule.
    const t = Math.floor(now.getTime() / 1000);
    expect(verifyWebhook({ secret: endpoint.secret, signature: signWebhook(endpoint.secret, t, d.body), body: d.body, now }).id).toBe(events[0]!.id);
  });
});

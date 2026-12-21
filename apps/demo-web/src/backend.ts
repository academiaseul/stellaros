/**
 * The public demo's "server", running in the visitor's browser (ADR 021). HTTP-free: the page
 * hands it { method, path, headers, body } and gets { status, body } back.
 *
 * It is the real product code — KernelService, VaultSetupService, AuthService (signing tickets),
 * policy checker, Explainer, audit chain — over PGlite and FakeChainAccess. Only the transport and
 * login differ from apps/api/src/app.ts:
 *   - login: the page says which demo persona is looking at the console (no email);
 *   - routes: the same paths and methods as app.ts (test/parity.test.ts keeps them in step).
 * Nothing here touches a network. The "hardware keys" of the other demo people are simulated:
 * random keys created in this browser for the fake chain only.
 */
import { Keypair, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { FakeChainAccess, PASSPHRASE } from '@stellaros/chain-stellar';
import type { Db } from '@stellaros/db/core';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { AuthError, AuthService, type Mailer } from '../../api/src/auth.js';
import { KernelService, ServiceError, type Role } from '../../api/src/service.js';
import { VaultSetupService, type PlanMember } from '../../api/src/vault-setup.js';

export interface DemoRequest {
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Person whose screen sent the request (the demo's stand-in for a login session). */
  persona?: string;
  /** Which part of the page sent it ('console', 'device', 'shell'); echoed in change notices. */
  from?: string;
}
export interface DemoResponse {
  status: number;
  body: unknown;
}

export type DeviceKind = 'phone' | 'hardware' | 'none';
export interface Persona {
  personId: string;
  displayName: string;
  role: Role;
  title: string;
  device: DeviceKind;
  /** The phone key is simulated (browser without WebCrypto Ed25519). */
  simulatedPhone?: boolean;
}

/** The demo company. Ana signs with a real in-browser key on her "phone"; others hold simulated hardware keys. */
const CAST: { name: string; role: Role; title: string; device: DeviceKind; signerRole?: 'cold_backup' }[] = [
  { name: 'Pam', role: 'preparer', title: 'Finance assistant: drafts payments, cannot approve', device: 'none' },
  { name: 'Ana', role: 'approver', title: 'Controller: approves on her phone', device: 'phone' },
  { name: 'Ben', role: 'approver', title: 'CFO: approves with a hardware key', device: 'hardware' },
  { name: 'Cy', role: 'owner', title: 'CEO and owner: sets up vaults', device: 'hardware' },
  { name: 'Safe', role: 'admin', title: 'Cold backup key kept in a safe', device: 'hardware', signerRole: 'cold_backup' },
];
const SUPPLIER_NAME = 'Andes Coffee Supply (payee)';

interface World {
  orgId: string;
  personas: Persona[];
  supplier: string;
  /** Simulated hardware devices: personId → secret seed (hex). Demo-only, fake chain only. */
  devices: Record<string, string>;
}

/** The demo sends no email (emails: false). */
const noMail: Mailer = { emails: false, sendLoginLink: async () => undefined, sendNotice: async () => undefined };

// ---------------------------------------------------------------------------------------------
// Persistence of demo-only state (the world description and the fake chain) next to the real tables.

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const toJson = (v: unknown): Json => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? { $big: x.toString() } : x))) as Json;
const fromJson = <T>(v: Json): T => JSON.parse(JSON.stringify(v), (_k, x) => (x && typeof x === 'object' && '$big' in x ? BigInt((x as { $big: string }).$big) : x)) as T;

async function getState<T>(db: Db, k: string): Promise<T | null> {
  const r = (await db.query<{ v: Json }>('SELECT v FROM demo_state WHERE k = $1', [k])).rows[0];
  return r ? fromJson<T>(r.v) : null;
}
async function putState(db: Db, k: string, v: unknown): Promise<void> {
  await db.query('INSERT INTO demo_state (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v', [k, JSON.stringify(toJson(v))]);
}

function chainSnapshot(chain: FakeChainAccess) {
  return { ledger: chain.ledger, accounts: [...chain.accounts.values()], outcomes: [...chain.outcomes.entries()] };
}
function restoreChain(chain: FakeChainAccess, s: ReturnType<typeof chainSnapshot>) {
  chain.ledger = s.ledger;
  for (const a of s.accounts) chain.accounts.set(a.address, a);
  for (const [h, o] of s.outcomes) chain.outcomes.set(h, o);
}

// ---------------------------------------------------------------------------------------------

const route = (method: 'GET' | 'POST', pattern: string) => {
  const names: string[] = [];
  const re = new RegExp(`^${pattern.replace(/:([a-zA-Z]+)/g, (_m, n: string) => (names.push(n), '([^/]+)'))}$`);
  return { method, pattern, match: (p: string) => { const m = re.exec(p); return m ? Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)])) : null; } };
};

type Ctx = {
  req: DemoRequest;
  params: Record<string, string>;
  body: Record<string, unknown>;
  actor: (scope?: { roundId?: string }) => Promise<string>;
  /** A write on a round (sign, reject): with a signing ticket it uses the ticket up, as in app.ts. */
  roundWrite: <T>(roundId: string, write: (personId: string) => Promise<T>) => Promise<T>;
  bearer: () => string;
};
type Handler = (c: Ctx) => Promise<unknown>;
class Created {
  constructor(readonly body: unknown) {}
}
const created = (body: unknown) => new Created(body);

export class DemoBackend {
  readonly service: KernelService;
  private readonly auth: AuthService;
  private readonly vaults: VaultSetupService;
  private readonly routes: { r: ReturnType<typeof route>; h: Handler }[] = [];

  private constructor(
    readonly db: Db,
    readonly chain: FakeChainAccess,
    readonly world: World,
  ) {
    this.service = new KernelService({ db, chain });
    this.auth = new AuthService(db, noMail, { consoleOrigin: 'demo' });
    // The fake chain reports a successful submission as 'pending' until polled, and vault setup
    // waits 1 s between polls while holding the worker's single queue. Resolve it at once.
    const instant = new Proxy(chain, {
      get: (t, k) =>
        k === 'submit'
          ? async (tx: Parameters<FakeChainAccess['submit']>[0]) => {
              const o = await t.submit(tx);
              return o.status === 'pending' ? t.getOutcome(o.hash) : o;
            }
          : typeof t[k as keyof FakeChainAccess] === 'function'
            ? (t[k as keyof FakeChainAccess] as (...a: unknown[]) => unknown).bind(t)
            : t[k as keyof FakeChainAccess],
    });
    this.vaults = new VaultSetupService(db, instant, this.service, {
      // "Friendbot" for the fake chain: the new vault starts with 10,000 test XLM.
      fund: async (pub) => chain.addAccount({ address: pub, sequence: 900n, balanceStroops: 100_000_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] }),
    });
    this.defineRoutes();
  }

  /** Open the demo world in `db` (already migrated), creating it on first use. */
  static async open(db: Db): Promise<DemoBackend> {
    await db.query('CREATE TABLE IF NOT EXISTS demo_state (k text PRIMARY KEY, v jsonb NOT NULL)');
    const chain = new FakeChainAccess('testnet');
    let world = await getState<World>(db, 'world');
    const snap = await getState<ReturnType<typeof chainSnapshot>>(db, 'chain');
    if (world && snap) restoreChain(chain, snap);
    else world = await DemoBackend.seed(db, chain);
    return new DemoBackend(db, chain, world);
  }

  private static async seed(db: Db, chain: FakeChainAccess): Promise<World> {
    const kernel = new KernelService({ db, chain });
    const org = await kernel.bootstrapOrg({
      name: 'Andes Trading Co (demo)',
      members: CAST.map((c) => ({ displayName: c.name, role: c.role, email: `${c.name.toLowerCase()}@example.com` })),
    });
    const personas: Persona[] = CAST.map((c) => ({ personId: org.members.find((m) => m.displayName === c.name)!.personId, displayName: c.name, role: c.role, title: c.title, device: c.device }));
    const devices: Record<string, string> = {};
    for (const c of CAST.filter((x) => x.device === 'hardware')) {
      const p = personas.find((x) => x.displayName === c.name)!;
      const kp = Keypair.random();
      devices[p.personId] = Buffer.from(kp.rawSecretKey()).toString('hex');
      await kernel.registerSigningKey({
        personId: p.personId,
        publicKey: kp.publicKey(),
        deviceClass: c.signerRole === 'cold_backup' ? 'hardware_other' : 'ledger',
        ...(c.signerRole ? { signerRole: c.signerRole } : {}),
        proof: sep53Sign(kp, keyRegistrationMessage(p.personId, kp.publicKey())),
      });
    }
    const supplier = Keypair.random().publicKey();
    chain.addAccount({ address: supplier, sequence: 1n, balanceStroops: 50_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
    const world: World = { orgId: org.orgId, personas, supplier, devices };
    await putState(db, 'world', world);
    await putState(db, 'chain', chainSnapshot(chain));
    return world;
  }

  /** Save the fake chain (call after anything that may have changed it). */
  async persist(): Promise<void> {
    await putState(this.db, 'chain', chainSnapshot(this.chain));
  }

  /** The routes this backend serves, for the parity test against apps/api. */
  routeTable(): { method: string; pattern: string }[] {
    return this.routes.map(({ r }) => ({ method: r.method, pattern: r.pattern }));
  }

  async handle(req: DemoRequest): Promise<DemoResponse> {
    const path = req.path.split('?')[0]!;
    for (const { r, h } of this.routes) {
      if (r.method !== req.method) continue;
      const params = r.match(path);
      if (!params) continue;
      const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const authz = headers['authorization'];
      const bearer = () => {
        if (!authz?.startsWith('Bearer ')) throw new ServiceError('UNAUTHENTICATED', 401, 'signing link required');
        return authz.slice(7).trim();
      };
      // Mirrors app.ts: a ticket only works for its own round; otherwise the "session" is the persona.
      const actor = async (scope: { roundId?: string } = {}) => {
        if (authz?.startsWith('Bearer ')) {
          if (!scope.roundId) throw new ServiceError('TICKET_SCOPE', 403, 'signing tickets only work on their own round');
          return this.auth.resolveTicket(authz.slice(7).trim(), scope.roundId);
        }
        if (req.persona && this.world.personas.some((p) => p.personId === req.persona)) return req.persona;
        throw new ServiceError('UNAUTHENTICATED', 401, 'authentication required');
      };
      const roundWrite = async <T>(roundId: string, write: (personId: string) => Promise<T>): Promise<T> =>
        authz?.startsWith('Bearer ') ? this.auth.writeWithTicket(authz.slice(7).trim(), roundId, write) : write(await actor({ roundId }));
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      try {
        const out = await h({ req: { ...req, headers }, params, body, actor, roundWrite, bearer });
        if (req.method === 'POST') await this.persist();
        return out instanceof Created ? { status: 201, body: out.body } : { status: 200, body: out };
      } catch (e) {
        if (req.method === 'POST') await this.persist();
        if (e instanceof ServiceError) return { status: e.status, body: { error: { code: e.code, message: e.message } } };
        if (e instanceof AuthError) return { status: e.code === 'STEP_UP_REQUIRED' ? 403 : 401, body: { error: { code: e.code, message: e.message } } };
        return { status: 500, body: { error: { code: 'INTERNAL', message: (e as Error).message } } };
      }
    }
    return { status: 404, body: { error: { code: 'NOT_FOUND', message: `no route ${req.method} ${path}` } } };
  }

  /**
   * Background worker step, as in apps/api/src/server.ts: expire open rounds past their time limit
   * and recover interrupted submissions (sweep), then confirm submitted transactions. Rounds the
   * sweep moved count as both checked and finished.
   */
  async tick(): Promise<{ checked: number; finished: number }> {
    const swept = await this.service.sweep();
    const r = await this.service.confirmPending();
    const moved = swept.expired + swept.recovered;
    if (r.finished || moved) await this.persist();
    return { checked: r.checked + moved, finished: r.finished + moved };
  }

  // -------------------------------------------------------------------------------------------
  private on(method: 'GET' | 'POST', pattern: string, h: Handler) {
    this.routes.push({ r: route(method, pattern), h });
  }

  private defineRoutes() {
    const s = this.service;
    const str = (v: unknown, name: string): string => {
      if (typeof v !== 'string' || !v) throw new ServiceError('BAD_REQUEST', 400, `body/${name} is required`);
      return v;
    };
    const members = (v: unknown): PlanMember[] => {
      if (!Array.isArray(v) || v.length < 3) throw new ServiceError('BAD_REQUEST', 400, 'body/members must have at least 3 items');
      return v as PlanMember[];
    };

    this.on('POST', '/v1/auth/logout', async () => ({ ok: true }));
    this.on('POST', '/v1/rounds/:id/ticket', async ({ params, actor }) => {
      const personId = await actor();
      await s.requireRoundSigner(personId, params.id!); // owners, admins and approvers only
      // The demo has no real sessions (the persona stands in for one), so the ticket is bound to none.
      return this.auth.issueSigningTicket(personId, params.id!, null);
    });

    this.on('GET', '/v1/me', async ({ actor }) => s.me(await actor()));
    this.on('GET', '/v1/orgs/:orgId/wallets', async ({ params, actor }) => s.listWallets(params.orgId!, await actor()));
    this.on('GET', '/v1/orgs/:orgId/members', async ({ params, actor }) => s.listMembers(params.orgId!, await actor()));

    const vs = this.vaults;
    this.on('POST', '/v1/orgs/:orgId/vaults/plan', async ({ params, body, actor }) => vs.plan(params.orgId!, await actor(), members(body.members)));
    this.on('POST', '/v1/orgs/:orgId/vaults/setup', async ({ params, body, actor }) =>
      created(await vs.issueTicket(params.orgId!, await actor(), str(body.purpose, 'purpose') as 'operating', members(body.members))),
    );
    this.on('GET', '/v1/vault-setup', async ({ bearer }) => vs.get(bearer()));
    this.on('POST', '/v1/vault-setup/fund', async ({ bearer, body }) => vs.fund(bearer(), str(body.publicKey, 'publicKey')));
    this.on('POST', '/v1/vault-setup/build', async ({ bearer }) => vs.build(bearer()));
    this.on('POST', '/v1/vault-setup/submit', async ({ bearer, body }) => vs.submit(bearer(), str(body.signedXdr, 'signedXdr')));

    this.on('POST', '/v1/orgs/:orgId/members', async ({ params, body, actor }) =>
      created(await s.inviteMember({ orgId: params.orgId!, actor: await actor(), email: str(body.email, 'email'), displayName: str(body.displayName, 'displayName'), role: str(body.role, 'role') as Role })),
    );
    this.on('GET', '/v1/orgs/:orgId/proposals', async ({ params, actor }) => s.listProposals(params.orgId!, await actor()));

    // As app.ts's development route (the real API serves it only with development auth; production
    // uses registration links, which the demo does not need): 201 for a new key, 200 when this person
    // already registered it, 409 KEY_TAKEN when it belongs to someone else.
    this.on('POST', '/v1/signing-keys', async ({ body, actor }) => {
      const personId = await actor();
      const deviceClass = str(body.deviceClass, 'deviceClass') as 'in_app';
      const publicKey = str(body.publicKey, 'publicKey');
      const { status } = await s.registerSigningKey({ personId, publicKey, deviceClass, proof: str(body.proof, 'proof') });
      return status === 'registered' ? created({ publicKey, status }) : { publicKey, status };
    });
    this.on('POST', '/v1/orgs/:orgId/wallets/import', async ({ params, body, actor }) =>
      created(await s.importVault({ orgId: params.orgId!, actor: await actor(), address: str(body.address, 'address'), purpose: str(body.purpose, 'purpose') as 'operating' })),
    );
    this.on('POST', '/v1/orgs/:orgId/proposals', async ({ req, params, body, actor }) => {
      const idem = req.headers?.['idempotency-key'];
      if (typeof idem !== 'string' || idem.length < 8 || idem.length > 128) throw new ServiceError('IDEMPOTENCY_KEY_REQUIRED', 400, 'send an Idempotency-Key header (8–128 chars)');
      const asset = (body.asset ?? {}) as { code?: string; issuer?: string };
      const code = str(asset.code, 'asset/code');
      return created(
        await s.proposePayment({
          orgId: params.orgId!,
          actor: await actor(),
          idempotencyKey: idem,
          origin: 'api',
          walletId: str(body.walletId, 'walletId'),
          destination: str(body.destination, 'destination'),
          amount: str(body.amount, 'amount'),
          asset: code === 'XLM' && !asset.issuer ? { code: 'XLM' } : { code, issuer: asset.issuer ?? '' },
          ...(typeof body.memo === 'string' ? { memo: body.memo } : {}),
        }),
      );
    });
    this.on('GET', '/v1/orgs/:orgId/proposals/:id', async ({ params, actor }) => s.getProposal(params.orgId!, await actor(), params.id!));
    this.on('GET', '/v1/rounds/:id', async ({ params, actor }) => s.getRound(await actor({ roundId: params.id! }), params.id!));
    this.on('POST', '/v1/rounds/:id/signatures', async ({ params, body, roundWrite }) => {
      const publicKey = str(body.publicKey, 'publicKey');
      const signature = str(body.signature, 'signature');
      return roundWrite(params.id!, (actor) => s.addSignature({ actor, roundId: params.id!, publicKey, signature }));
    });
    this.on('POST', '/v1/rounds/:id/reject', async ({ params, body, roundWrite }) =>
      roundWrite(params.id!, (actor) => s.rejectRound({ actor, roundId: params.id!, ...(typeof body.reason === 'string' ? { reason: body.reason } : {}) })),
    );
    // As in app.ts: owners and admins, from the console; a signing ticket is refused (TICKET_SCOPE).
    this.on('POST', '/v1/rounds/:id/cancel', async ({ params, body, actor }) =>
      s.cancelRound({ actor: await actor(), roundId: params.id!, ...(typeof body.reason === 'string' && body.reason ? { reason: body.reason } : {}) }),
    );
    this.on('GET', '/v1/orgs/:orgId/audit', async ({ params, actor }) => s.auditTrail(params.orgId!, await actor()));

    // ----- Demo-only routes (not part of the product API) -----
    this.on('GET', '/demo/world', async () => ({
      orgId: this.world.orgId,
      personas: this.world.personas.map((p) => (p.device === 'phone' && this.world.devices[p.personId] ? { ...p, simulatedPhone: true } : p)),
      supplier: { name: SUPPLIER_NAME, address: this.world.supplier },
      progress: await this.progress(),
    }));

    /** Fallback for browsers without WebCrypto Ed25519: Ana's phone key is simulated like the hardware keys. */
    this.on('POST', '/demo/simulated-phone-key', async ({ actor }) => {
      const personId = await actor();
      const p = this.world.personas.find((x) => x.personId === personId);
      if (p?.device !== 'phone') throw new ServiceError('NO_PHONE', 400, 'only the phone persona has a phone');
      if (this.world.devices[personId]) return { ok: true };
      const kp = Keypair.random();
      // A fresh key, so always a new registration (with its audit record in the demo org).
      await s.registerSigningKey({ personId, publicKey: kp.publicKey(), deviceClass: 'in_app', proof: sep53Sign(kp, keyRegistrationMessage(personId, kp.publicKey())) });
      this.world.devices[personId] = Buffer.from(kp.rawSecretKey()).toString('hex');
      await putState(this.db, 'world', this.world);
      return created({ publicKey: kp.publicKey() });
    });

    /**
     * A simulated hardware wallet approves: the page has already re-decoded and shown the round
     * (same check as the signing origin); here the device's key signs the transaction hash.
     */
    this.on('POST', '/demo/hardware-sign', async ({ body, roundWrite }) => {
      const roundId = str(body.roundId, 'roundId');
      return roundWrite(roundId, async (personId) => {
        const seed = this.world.devices[personId];
        if (!seed) throw new ServiceError('NO_DEVICE', 400, 'this person has no simulated hardware key');
        const kp = Keypair.fromRawEd25519Seed(Buffer.from(seed, 'hex'));
        const round = await s.getRound(personId, roundId);
        const tx = TransactionBuilder.fromXDR(round.txXdr, PASSPHRASE[this.chain.network]) as Transaction;
        const signature = Buffer.from(kp.sign(Buffer.from(tx.hash()))).toString('base64');
        return s.addSignature({ actor: personId, roundId, publicKey: kp.publicKey(), signature });
      });
    });
  }

  /** Where the visitor is in the guided story, computed from the real tables. */
  private async progress() {
    const ana = this.world.personas.find((p) => p.device === 'phone')!;
    const q = async <T>(sql: string, params: unknown[]) => (await this.db.query<T>(sql, params)).rows[0];
    const anaKey = await q<{ public_key: string }>('SELECT public_key FROM signing_keys WHERE person_id = $1 LIMIT 1', [ana.personId]);
    const vault = await q<{ id: string }>(`SELECT id FROM wallets WHERE org_id = $1 AND status = 'active' LIMIT 1`, [this.world.orgId]);
    const proposal = await q<{ id: string; state: string }>('SELECT id, state FROM proposals WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1', [this.world.orgId]);
    const round = proposal ? await q<{ id: string; state: string }>('SELECT id, state FROM signing_rounds WHERE proposal_id = $1 ORDER BY created_at DESC LIMIT 1', [proposal.id]) : undefined;
    const sigs = round ? (await this.db.query<{ person_id: string }>('SELECT person_id FROM signatures WHERE round_id = $1', [round.id])).rows.map((r) => r.person_id) : [];
    return {
      anaKey: !!anaKey,
      vault: !!vault,
      proposalId: proposal?.id ?? null,
      proposalState: proposal?.state ?? null,
      roundState: round?.state ?? null,
      anaSigned: sigs.includes(ana.personId),
      signatures: sigs.length,
    };
  }
}

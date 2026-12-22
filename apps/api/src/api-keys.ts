/**
 * API keys for systems (developer API, roadmap phase 1).
 *
 *   console → POST /v1/orgs/:orgId/api-keys: session cookie from the console origin, a sign-in less
 *             than 15 minutes old, owner or admin. Answer: the key, shown this once.
 *   system  → Authorization: Bearer sos_test_<prefix>_<secret> on the routes that opt in:
 *             propose a payment ('propose'), read proposals, vaults and the audit log ('read').
 *
 * What a key can never do (invariant 3, login is not signing): sign or reject a round, ask for a
 * signing ticket, register a signing key, create or import a vault, invite members, create or
 * revoke keys. actor() refuses a key on every route that does not name a scope for it.
 *
 * A key acts for the owner or admin who created it: every call re-checks that person's role, so a
 * key stops working when they leave or are demoted. Only the SHA-256 of a key is stored. Creating
 * and revoking a key each commit with their audit record in one transaction (invariant 6).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { appendAudit } from '@stellaros/audit';
import type { Db } from '@stellaros/db';
import { hashToken } from './auth.js';
import { KernelService, ServiceError } from './service.js';

export const API_KEY_PREFIX = 'sos_test_';
export type ApiKeyScope = 'propose' | 'read';
const SCOPES: readonly ApiKeyScope[] = ['propose', 'read'];
/** Active keys per organisation. */
export const MAX_API_KEYS_PER_ORG = 10;
/** Requests per key per minute. */
export const API_KEY_RATE_PER_MINUTE = 120;
/** Creating a key needs a sign-in this fresh. */
export const API_KEY_STEP_UP_MS = 15 * 60 * 1000;

const err = (code: string, status: number, message: string) => new ServiceError(code, status, message);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A key that passed every check, for one request. */
export interface ApiKeyUse {
  keyId: string;
  prefix: string;
  orgId: string;
  /** The owner or admin the key acts for. */
  personId: string;
  /** null: every vault of the organisation. */
  walletIds: string[] | null;
}

interface Row {
  id: string;
  org_id: string;
  created_by: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  wallet_ids: string[] | null;
  created_at: string | Date;
  last_used_at: string | Date | null;
  revoked_at: string | Date | null;
}
const iso = (d: string | Date | null) => (d === null ? null : new Date(d).toISOString());

export class ApiKeyService {
  /** Request counts per key for the current minute (in memory: one server process). */
  private readonly windows = new Map<string, { minute: number; count: number }>();

  constructor(
    private readonly db: Db,
    private readonly kernel: KernelService,
    private readonly opts: { now?: () => Date } = {},
  ) {}

  private now() {
    return (this.opts.now ?? (() => new Date()))();
  }

  private async requireOwnerOrAdmin(orgId: string, personId: string) {
    const role = await this.kernel.roleOf(orgId, personId);
    if (!role) throw err('NOT_A_MEMBER', 403, 'not a member of this organisation');
    if (role !== 'owner' && role !== 'admin') throw err('FORBIDDEN', 403, `role ${role} cannot manage API keys`);
  }

  /** Create a key. The answer holds the key itself: it is never shown or stored again. */
  async create(input: { orgId: string; actor: string; name: string; scopes: ApiKeyScope[]; walletIds?: string[] }) {
    await this.requireOwnerOrAdmin(input.orgId, input.actor);
    const name = input.name.trim();
    if (name.length < 1 || name.length > 80) throw err('BAD_NAME', 400, 'give the key a name of 1 to 80 characters');
    const scopes = [...new Set(input.scopes)].sort();
    if (scopes.length === 0 || scopes.some((s) => !SCOPES.includes(s))) throw err('BAD_SCOPES', 400, `scopes must be one or both of: ${SCOPES.join(', ')}`);
    const walletIds = input.walletIds === undefined ? null : [...new Set(input.walletIds)];
    if (walletIds && (walletIds.length === 0 || walletIds.some((w) => !UUID.test(w)))) throw err('BAD_WALLETS', 400, 'walletIds must list at least one vault id, or be left out for every vault');

    // The prefix is 8 random hex characters and must be unique: on the rare clash, try again with a new one.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.createOnce({ orgId: input.orgId, actor: input.actor, name, scopes, walletIds });
      } catch (e) {
        const clash = (e as { code?: string }).code === '23505' && /api_keys_prefix_key/.test(String((e as { constraint?: string }).constraint ?? (e as Error).message));
        if (!clash || attempt >= 3) throw e;
      }
    }
  }

  private async createOnce(input: { orgId: string; actor: string; name: string; scopes: ApiKeyScope[]; walletIds: string[] | null }) {
    const { name, scopes, walletIds } = input;
    const id = randomUUID();
    const prefix = randomBytes(4).toString('hex');
    const key = `${API_KEY_PREFIX}${prefix}_${randomBytes(32).toString('base64url')}`;
    const at = this.now().toISOString();
    return this.db.tx(async (t) => {
      // One organisation at a time, so two requests cannot both pass the limit.
      await t.query('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [input.orgId]);
      const active = (await t.query<{ n: string | number }>('SELECT count(*) AS n FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL', [input.orgId])).rows[0]!;
      if (Number(active.n) >= MAX_API_KEYS_PER_ORG) throw err('TOO_MANY_API_KEYS', 409, `an organisation can have ${MAX_API_KEYS_PER_ORG} active API keys: revoke one first`);
      if (walletIds) {
        const found = (await t.query<{ id: string }>('SELECT id FROM wallets WHERE org_id = $1 AND id = ANY($2::uuid[])', [input.orgId, walletIds])).rows;
        if (found.length !== walletIds.length) throw err('BAD_WALLETS', 400, 'every vault in walletIds must belong to this organisation');
      }
      await t.query('INSERT INTO api_keys (id, org_id, created_by, name, prefix, key_hash, scopes, wallet_ids, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
        id, input.orgId, input.actor, name, prefix, hashToken(key), scopes, walletIds, at,
      ]);
      await appendAudit(t, { orgId: input.orgId, eventType: 'api_key.created', subjectRef: `apikey:${prefix}`, actor: `person:${input.actor}`, payload: { name, scopes, walletIds }, at });
      return { id, prefix, name, scopes, walletIds, createdAt: at, key };
    });
  }

  /** Every key of the organisation, newest first. Never the key itself. */
  async list(orgId: string, actor: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    const rows = (await this.db.query<Row>('SELECT id, org_id, created_by, name, prefix, scopes, wallet_ids, created_at, last_used_at, revoked_at FROM api_keys WHERE org_id = $1 ORDER BY created_at DESC, id', [orgId])).rows;
    return rows.map((r) => ({ id: r.id, prefix: r.prefix, name: r.name, scopes: r.scopes, walletIds: r.wallet_ids, createdBy: r.created_by, createdAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at), revokedAt: iso(r.revoked_at) }));
  }

  /** Revoke a key: it stops working at once. Revoking an already revoked key changes nothing. */
  async revoke(orgId: string, actor: string, keyId: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    const at = this.now().toISOString();
    return this.db.tx(async (t) => {
      const row = (await t.query<{ prefix: string; revoked_at: string | Date | null }>('SELECT prefix, revoked_at FROM api_keys WHERE id = $1 AND org_id = $2 FOR UPDATE', [keyId, orgId])).rows[0];
      if (!row) throw err('NOT_FOUND', 404, 'API key not found');
      if (row.revoked_at !== null) return { id: keyId, revokedAt: iso(row.revoked_at) };
      await t.query('UPDATE api_keys SET revoked_at = $2, revoked_by = $3 WHERE id = $1', [keyId, at, actor]);
      await appendAudit(t, { orgId, eventType: 'api_key.revoked', subjectRef: `apikey:${row.prefix}`, actor: `person:${actor}`, payload: {}, at });
      return { id: keyId, revokedAt: at };
    });
  }

  /**
   * Check a key for one request: it exists, is not revoked, is for this organisation, has the scope,
   * is under its rate limit, and its creator is still an owner or admin. Every failure before the
   * key is known answers the same 401, so a caller learns nothing about other keys.
   */
  async use(key: string, orgId: string, scope: ApiKeyScope): Promise<ApiKeyUse> {
    const bad = () => err('UNAUTHENTICATED', 401, 'API key is not valid');
    if (!key.startsWith(API_KEY_PREFIX) || key.length > 200) throw bad();
    const row = (await this.db.query<Row>('SELECT id, org_id, created_by, name, prefix, scopes, wallet_ids, created_at, last_used_at, revoked_at FROM api_keys WHERE key_hash = $1', [hashToken(key)])).rows[0];
    if (!row || row.revoked_at !== null) throw bad();
    // Every request made with a live key counts towards its limit, refused ones included.
    const now = this.now();
    const minute = Math.floor(now.getTime() / 60_000);
    const w = this.windows.get(row.id);
    if (!w || w.minute !== minute) {
      if (this.windows.size > 10_000) for (const [id, old] of this.windows) if (old.minute !== minute) this.windows.delete(id);
      this.windows.set(row.id, { minute, count: 1 });
    } else if (++w.count > API_KEY_RATE_PER_MINUTE) throw err('RATE_LIMITED', 429, `at most ${API_KEY_RATE_PER_MINUTE} requests a minute per API key`);

    if (row.org_id !== orgId) throw err('API_KEY_SCOPE', 403, 'this API key is for another organisation');
    if (!row.scopes.includes(scope)) throw err('API_KEY_SCOPE', 403, `this API key does not have the '${scope}' scope`);

    const role = await this.kernel.roleOf(row.org_id, row.created_by);
    if (role !== 'owner' && role !== 'admin') throw err('API_KEY_SCOPE', 403, 'the person who created this API key is no longer an owner or admin');

    // Last use, to the minute: enough to spot a forgotten key, without a write on every request.
    if (row.last_used_at === null || now.getTime() - new Date(row.last_used_at).getTime() >= 60_000) await this.db.query('UPDATE api_keys SET last_used_at = $2 WHERE id = $1', [row.id, now.toISOString()]);
    return { keyId: row.id, prefix: row.prefix, orgId: row.org_id, personId: row.created_by, walletIds: row.wallet_ids };
  }

  /** A key limited to some vaults may only touch those. */
  requireWallet(use: ApiKeyUse, walletId: string) {
    if (use.walletIds && !use.walletIds.includes(walletId)) throw err('API_KEY_SCOPE', 403, 'this API key is not allowed on that vault');
  }

  /** The same, for a proposal: its vault must be one of the key's. Unknown proposals answer 404. */
  async requireProposal(use: ApiKeyUse, proposalId: string) {
    if (!use.walletIds) return;
    const p = (await this.db.query<{ wallet_id: string }>('SELECT wallet_id FROM proposals WHERE id = $1 AND org_id = $2', [proposalId, use.orgId])).rows[0];
    if (!p) throw err('NOT_FOUND', 404, 'proposal not found');
    this.requireWallet(use, p.wallet_id);
  }
}

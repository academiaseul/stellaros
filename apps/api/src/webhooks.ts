/**
 * Signed webhooks (developer API, roadmap phase 1): the server tells an organisation's own systems
 * what happened to its payments.
 *
 *   console → POST /v1/orgs/:orgId/webhooks: session cookie from the console origin, a sign-in less
 *             than 15 minutes old, owner or admin. Answer: the endpoint and its signing secret, once.
 *   worker  → tick(): reads new audit records, queues one delivery per endpoint that wants the
 *             event, and sends what is due.
 *
 * Events come from the audit log and nowhere else. Every state change already commits with its
 * audit record (invariant 6), so the log is the outbox: a webhook cannot report something that did
 * not happen, and each event names the audit record it came from (sequence number and hash).
 *
 * The signing secret is never stored. It is derived from the server's WEBHOOK_SIGNING_KEY, the
 * endpoint's id and the number of times its secret was replaced, so a copy of the database holds
 * no secret. That key signs notifications only: it
 * is not a Stellar key and can sign no transaction (invariant 1).
 *
 * This file makes no network call itself: the transport is passed in (webhook-transport.ts in
 * production, which refuses private and internal addresses).
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendAudit } from '@stellaros/audit';
import type { Db } from '@stellaros/db';
import { KernelService, ServiceError } from './service.js';

/** Event types an endpoint can receive: the audit log's own names for what happens to a payment. */
export const WEBHOOK_EVENTS = [
  'proposal.created',
  'round.opened',
  'signature.added',
  'round.submitted',
  'round.failed',
  'round.rejected',
  'round.cancelled',
  'round.expired',
  'round.stale',
  'transaction.confirmed',
  'transaction.failed',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];
/** Live endpoints per organisation. */
export const MAX_WEBHOOKS_PER_ORG = 5;
/** Attempts per delivery, the first included. */
export const WEBHOOK_MAX_ATTEMPTS = 8;
/** Wait before attempt 2, 3, … 8: about 21 hours in all. */
export const WEBHOOK_BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000];
/** Creating an endpoint needs a sign-in this fresh. */
export const WEBHOOK_STEP_UP_MS = 15 * 60 * 1000;
/** How long one attempt may take. */
export const WEBHOOK_TIMEOUT_MS = 5_000;
/** While an attempt is being made, nobody else picks the delivery up for this long. */
const LEASE_MS = 60_000;
/**
 * One pass sends at most this many deliveries to one address (and stops early once that address has
 * used up one attempt's time limit), and sends to this many addresses at once.
 */
const PER_ENDPOINT_PER_PASS = 10;
const ENDPOINTS_AT_ONCE = 8;
const ENDPOINTS_PER_PASS = 40;
/** Finished deliveries (delivered, failed, cancelled) are deleted this long after they finished. */
export const WEBHOOK_KEEP_MS = 30 * 24 * 3600 * 1000;
/** How often a worker looks for deliveries to delete. */
const PRUNE_EVERY_MS = 3600 * 1000;
export const WEBHOOK_SECRET_PREFIX = 'whsec_';

const err = (code: string, status: number, message: string) => new ServiceError(code, status, message);
const iso = (d: string | Date | null) => (d === null ? null : new Date(d).toISOString());

/** Sends one request and answers the HTTP status. Throws an Error whose message is a short code. */
export type WebhookTransport = (req: { url: string; headers: Record<string, string>; body: string; timeoutMs: number }) => Promise<{ status: number }>;

/**
 * The address must be public https: no http, no credentials in the address, no IP address, no
 * local or internal name. (The transport checks again where the name really resolves to.)
 * `allowLocal` is for development and tests only: it also takes http://127.0.0.1 and localhost.
 */
export function checkWebhookUrl(text: string, allowLocal = false): string {
  const bad = (why: string) => err('BAD_URL', 400, `webhook address ${why}`);
  const tooLong = () => bad('must be at most 2000 characters');
  if (typeof text !== 'string' || text.length > 2000) throw tooLong();
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    throw bad('is not a valid address');
  }
  if (u.href.length > 2000) throw tooLong(); // as it is stored: other alphabets grow when encoded
  if (u.username || u.password) throw bad('must not contain a user name or password');
  if (u.hash) throw bad('must not contain a fragment (#…)');
  const host = u.hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1';
  if (allowLocal && local && (u.protocol === 'http:' || u.protocol === 'https:')) return u.href;
  if (u.protocol !== 'https:') throw bad('must start with https://');
  if (/^[0-9.]+$/.test(host) || host.includes(':') || host.startsWith('[')) throw bad('must be a host name, not an IP address');
  if (!host.includes('.') || host.endsWith('.') || /(^|\.)(localhost|local|internal|lan|home|corp|intranet|test|invalid|example|onion)$/.test(host)) throw bad('must be a public host name');
  return u.href;
}

/** The value of the `StellarOS-Signature` header for one attempt. */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * What a receiver does with each request: recompute the signature over `<t>.<raw body>` with the
 * endpoint's secret, compare in constant time, and refuse a timestamp more than 5 minutes off.
 */
export function verifyWebhookSignature(secret: string, header: string, body: string, opts: { now?: Date; toleranceSeconds?: number } = {}): boolean {
  const parts = new Map(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.get('t'));
  const v1 = parts.get('v1') ?? '';
  if (!Number.isSafeInteger(t) || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const nowSeconds = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - t) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(v1, 'hex'));
}

interface AuditRow {
  seq: number;
  hash: string;
  event_type: string;
  subject_ref: string;
  actor: string;
  payload: Record<string, unknown> | string;
  at: string | Date;
}

/** Fields of an audit payload that go into an event, when present. Named one by one: nothing else leaves. */
const DATA_FIELDS = ['proposalId', 'proposalState', 'txHash', 'ledger', 'code', 'publicKey', 'outcome'] as const;

/** The event sent for one audit record. Only ids, states, hashes and codes: no names, emails or amounts. */
export function webhookEvent(orgId: string, r: AuditRow) {
  const payload = (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as Record<string, unknown>;
  const data: Record<string, string | number> = {};
  const [kind, id] = r.subject_ref.split(':');
  if (kind === 'proposal' && id) data.proposalId = id;
  if (kind === 'round' && id) data.roundId = id;
  for (const f of DATA_FIELDS) {
    const v = payload[f];
    if (typeof v === 'string' || typeof v === 'number') data[f] = v;
  }
  if (r.event_type === 'proposal.created' && typeof payload.state === 'string') data.proposalState = payload.state;
  return {
    id: `evt_${r.hash.slice(0, 32)}`,
    type: r.event_type,
    createdAt: new Date(r.at).toISOString(),
    orgId,
    /** The audit record this event was read from: check it with GET /v1/orgs/{orgId}/audit. */
    audit: { seq: r.seq, hash: r.hash },
    actor: r.actor,
    data,
  };
}

interface EndpointRow {
  id: string;
  org_id: string;
  created_by: string;
  url: string;
  events: string[] | null;
  cursor_seq: number;
  created_at: string | Date;
  deleted_at: string | Date | null;
  secret_version: number;
  secret_rotated_at: string | Date | null;
}

export class WebhookService {
  private readonly signingKey: Buffer;
  /** Creating an endpoint needs a sign-in this fresh. */
  readonly stepUpMs = WEBHOOK_STEP_UP_MS;
  private prunedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly db: Db,
    private readonly kernel: KernelService,
    private readonly opts: {
      /** WEBHOOK_SIGNING_KEY: at least 32 characters of secret. Endpoint secrets are derived from it. */
      signingKey: string;
      transport: WebhookTransport;
      now?: () => Date;
      /** Development and tests only: accept http://127.0.0.1 and localhost addresses. */
      allowLocal?: boolean;
    },
  ) {
    if (opts.signingKey.length < 32) throw new Error('WEBHOOK_SIGNING_KEY must be at least 32 characters');
    this.signingKey = Buffer.from(opts.signingKey, 'utf8');
  }

  private now() {
    return (this.opts.now ?? (() => new Date()))();
  }

  /**
   * The endpoint's signing secret. Derived, never stored. `version` counts from 1 and goes up each
   * time the secret is replaced; version 1 is derived as it was before secrets could be replaced.
   */
  private secret(endpointId: string, version: number): string {
    if (!Number.isInteger(version) || version < 1) throw new Error('webhook secret version must be a whole number from 1');
    return WEBHOOK_SECRET_PREFIX + createHmac('sha256', this.signingKey).update(version === 1 ? `webhook-endpoint:${endpointId}` : `webhook-endpoint:${endpointId}:v${version}`).digest('base64url');
  }

  private async requireOwnerOrAdmin(orgId: string, personId: string) {
    const role = await this.kernel.roleOf(orgId, personId);
    if (!role) throw err('NOT_A_MEMBER', 403, 'not a member of this organisation');
    if (role !== 'owner' && role !== 'admin') throw err('FORBIDDEN', 403, `role ${role} cannot manage webhooks`);
  }

  /** `url` is the full address while live, and only its origin once deleted. */
  private view(r: EndpointRow) {
    return { id: r.id, url: r.url, events: r.events, createdBy: r.created_by, createdAt: iso(r.created_at), deletedAt: iso(r.deleted_at), secretRotatedAt: iso(r.secret_rotated_at) };
  }

  /** Register an address. The answer holds the signing secret: it is not shown again. */
  async create(input: { orgId: string; actor: string; url: string; events?: string[] }) {
    await this.requireOwnerOrAdmin(input.orgId, input.actor);
    const url = checkWebhookUrl(input.url, this.opts.allowLocal);
    const events = input.events === undefined ? null : [...new Set(input.events)].sort();
    if (events && (events.length === 0 || events.some((e) => !(WEBHOOK_EVENTS as readonly string[]).includes(e)))) throw err('BAD_EVENTS', 400, `events must be left out for every event, or list some of: ${WEBHOOK_EVENTS.join(', ')}`);
    const id = randomUUID();
    const at = this.now().toISOString();
    return this.db.tx(async (t) => {
      // One organisation at a time, so two requests cannot both pass the limit.
      await t.query('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [input.orgId]);
      const live = (await t.query<{ n: string | number }>('SELECT count(*) AS n FROM webhook_endpoints WHERE org_id = $1 AND deleted_at IS NULL', [input.orgId])).rows[0]!;
      if (Number(live.n) >= MAX_WEBHOOKS_PER_ORG) throw err('TOO_MANY_WEBHOOKS', 409, `an organisation can have ${MAX_WEBHOOKS_PER_ORG} webhook addresses: delete one first`);
      // The address can hold a token in its path, and the audit log is kept for good: only the host goes there.
      const record = await appendAudit(t, { orgId: input.orgId, eventType: 'webhook.created', subjectRef: `webhook:${id}`, actor: `person:${input.actor}`, payload: { host: new URL(url).host, events }, at });
      // Events start after this record: the endpoint hears only what happens from now on.
      await t.query('INSERT INTO webhook_endpoints (id, org_id, created_by, url, events, cursor_seq, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, input.orgId, input.actor, url, events, record.seq, at]);
      return { id, url, events, createdAt: at, secret: this.secret(id, 1) };
    });
  }

  /** Every address of the organisation, newest first, deleted ones included. Never a secret. */
  async list(orgId: string, actor: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    const rows = (await this.db.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE org_id = $1 ORDER BY created_at DESC, id', [orgId])).rows;
    return rows.map((r) => this.view(r));
  }

  /**
   * Stop sending to an address, at once: deliveries still waiting are cancelled and never sent.
   * Only the origin of the address is kept (its path or query can hold a token). Deleting twice
   * changes nothing.
   */
  async remove(orgId: string, actor: string, endpointId: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    const at = this.now().toISOString();
    return this.db.tx(async (t) => {
      const row = (await t.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = $1 AND org_id = $2 FOR UPDATE', [endpointId, orgId])).rows[0];
      if (!row) throw err('NOT_FOUND', 404, 'webhook not found');
      if (row.deleted_at !== null) return { id: endpointId, deletedAt: iso(row.deleted_at) };
      await t.query('UPDATE webhook_endpoints SET deleted_at = $2, deleted_by = $3, url = $4 WHERE id = $1', [endpointId, at, actor, `${new URL(row.url).origin}/`]);
      await t.query(`UPDATE webhook_deliveries SET status = 'cancelled', last_error = 'endpoint_deleted', finished_at = $2 WHERE endpoint_id = $1 AND status = 'pending'`, [endpointId, at]);
      await appendAudit(t, { orgId, eventType: 'webhook.deleted', subjectRef: `webhook:${endpointId}`, actor: `person:${actor}`, payload: {}, at });
      return { id: endpointId, deletedAt: at };
    });
  }

  /**
   * Replace an address's signing secret, at once. The answer holds the new secret: it is not shown
   * again. Every attempt that starts after this commits is signed with the new secret, deliveries
   * still waiting or being retried included. An attempt already in flight was signed with the old
   * one. A delivery gets no extra attempts.
   */
  async rotateSecret(orgId: string, actor: string, endpointId: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    const at = this.now().toISOString();
    return this.db.tx(async (t) => {
      const row = (await t.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = $1 AND org_id = $2 FOR UPDATE', [endpointId, orgId])).rows[0];
      if (!row || row.deleted_at !== null) throw err('NOT_FOUND', 404, 'webhook not found');
      const version = row.secret_version + 1;
      await t.query('UPDATE webhook_endpoints SET secret_version = $2, secret_rotated_at = $3 WHERE id = $1', [endpointId, version, at]);
      // The log says that it happened and who did it, never the secret.
      await appendAudit(t, { orgId, eventType: 'webhook.secret_rotated', subjectRef: `webhook:${endpointId}`, actor: `person:${actor}`, payload: { version }, at });
      return { id: endpointId, secret: this.secret(endpointId, version), secretRotatedAt: at };
    });
  }

  private async endpointOf(orgId: string, endpointId: string) {
    const row = (await this.db.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = $1 AND org_id = $2', [endpointId, orgId])).rows[0];
    if (!row) throw err('NOT_FOUND', 404, 'webhook not found');
    return row;
  }

  /** The latest 50 deliveries to an address (a deleted one too), newest first, and how the last attempt at each ended. */
  async deliveries(orgId: string, actor: string, endpointId: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    await this.endpointOf(orgId, endpointId);
    const rows = (
      await this.db.query<{ id: string; event_id: string; event_type: string; status: string; attempts: number; next_attempt_at: string | Date; last_status: number | null; last_error: string | null; created_at: string | Date; delivered_at: string | Date | null }>(
        'SELECT id, event_id, event_type, status, attempts, next_attempt_at, last_status, last_error, created_at, delivered_at FROM webhook_deliveries WHERE endpoint_id = $1 ORDER BY created_at DESC, audit_seq DESC NULLS FIRST, id LIMIT 50',
        [endpointId],
      )
    ).rows;
    return rows.map((d) => ({
      id: d.id,
      eventId: d.event_id,
      eventType: d.event_type,
      status: d.status,
      attempts: d.attempts,
      lastStatus: d.last_status,
      lastError: d.last_error,
      createdAt: iso(d.created_at),
      deliveredAt: iso(d.delivered_at),
      nextAttemptAt: d.status === 'pending' ? iso(d.next_attempt_at) : null,
    }));
  }

  /** Queue a `webhook.test` event for an address. While one is waiting, asking again answers that one. */
  async test(orgId: string, actor: string, endpointId: string) {
    await this.requireOwnerOrAdmin(orgId, actor);
    const at = this.now().toISOString();
    return this.db.tx(async (t) => {
      const row = (await t.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = $1 AND org_id = $2 FOR UPDATE', [endpointId, orgId])).rows[0];
      if (!row || row.deleted_at !== null) throw err('NOT_FOUND', 404, 'webhook not found');
      const waiting = (await t.query<{ id: string; event_id: string }>(`SELECT id, event_id FROM webhook_deliveries WHERE endpoint_id = $1 AND audit_seq IS NULL AND status = 'pending' LIMIT 1`, [endpointId])).rows[0];
      if (waiting) return { deliveryId: waiting.id, eventId: waiting.event_id };
      const deliveryId = randomUUID();
      const eventId = `evt_test_${randomUUID().replaceAll('-', '')}`;
      const body = JSON.stringify({ id: eventId, type: 'webhook.test', createdAt: at, orgId, audit: null, actor: `person:${actor}`, data: {} });
      await t.query(`INSERT INTO webhook_deliveries (id, endpoint_id, org_id, audit_seq, event_id, event_type, body, status, next_attempt_at, created_at) VALUES ($1, $2, $3, NULL, $4, 'webhook.test', $5, 'pending', $6, $6)`, [deliveryId, endpointId, orgId, eventId, body, at]);
      return { deliveryId, eventId };
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Worker

  /** One pass: queue deliveries for new audit records, then send what is due. Safe to run from two workers. */
  async tick(): Promise<{ queued: number; delivered: number; retrying: number; failed: number }> {
    const queued = await this.queue();
    const sent = await this.deliverDue();
    const now = this.now().getTime();
    if (now - this.prunedAt >= PRUNE_EVERY_MS) {
      await this.db.query(`DELETE FROM webhook_deliveries WHERE status <> 'pending' AND finished_at < $1`, [new Date(now - WEBHOOK_KEEP_MS).toISOString()]);
      this.prunedAt = now;
    }
    return { queued, ...sent };
  }

  /** Read each live endpoint's organisation log past its cursor and queue the events it wants. */
  private async queue(): Promise<number> {
    const endpoints = (await this.db.query<{ id: string }>('SELECT id FROM webhook_endpoints WHERE deleted_at IS NULL ORDER BY created_at, id')).rows;
    let queued = 0;
    for (const { id } of endpoints)
      queued += await this.db.tx(async (t) => {
        // The row lock is the cursor's lock: a second worker waits here and then sees the new cursor.
        const e = (await t.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id])).rows[0];
        if (!e) return 0;
        // Audit records of one organisation commit in sequence order (appendAudit holds the
        // organisation's row lock until its transaction ends), so nothing can appear below the cursor.
        const records = (await t.query<AuditRow>('SELECT seq, hash, event_type, subject_ref, actor, payload, at FROM audit_records WHERE org_id = $1 AND seq > $2 ORDER BY seq LIMIT 200', [e.org_id, e.cursor_seq])).rows;
        if (!records.length) return 0;
        const at = this.now().toISOString();
        let n = 0;
        for (const r of records) {
          if (!(WEBHOOK_EVENTS as readonly string[]).includes(r.event_type)) continue;
          if (e.events && !e.events.includes(r.event_type)) continue;
          const event = webhookEvent(e.org_id, r);
          const added = await t.query(
            `INSERT INTO webhook_deliveries (id, endpoint_id, org_id, audit_seq, event_id, event_type, body, status, next_attempt_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $8)
             ON CONFLICT (endpoint_id, audit_seq) DO NOTHING RETURNING id`,
            [randomUUID(), e.id, e.org_id, r.seq, event.id, event.type, JSON.stringify(event), at],
          );
          n += added.rows.length;
        }
        await t.query('UPDATE webhook_endpoints SET cursor_seq = $2 WHERE id = $1', [e.id, records[records.length - 1]!.seq]);
        return n;
      });
    return queued;
  }

  /**
   * Send what is due. Each address gets its deliveries one after the other, oldest first and in the
   * audit log's order, and a pass stops sending to an address after a failure or once it has taken
   * one attempt's time limit; different addresses are sent to at the same time. So a dead address
   * costs the others nothing, and a slow one at most about two time limits per pass. A retried
   * event can arrive after a newer one. (One request at a time per address holds for one worker;
   * two workers may each send to the same address.)
   */
  private async deliverDue(): Promise<{ delivered: number; retrying: number; failed: number }> {
    const now = this.now().toISOString();
    const out = { delivered: 0, retrying: 0, failed: 0 };
    out.failed += await this.giveUpInterrupted(now);
    const due = (
      await this.db.query<{ id: string; endpoint_id: string }>(
        `SELECT id, endpoint_id FROM (
           SELECT d.id, d.endpoint_id, d.next_attempt_at, d.created_at, d.audit_seq,
                  row_number() OVER (PARTITION BY d.endpoint_id ORDER BY d.next_attempt_at, d.created_at, d.audit_seq NULLS LAST, d.id) AS n
             FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
            WHERE d.status = 'pending' AND d.next_attempt_at <= $1 AND d.attempts < $2 AND e.deleted_at IS NULL
         ) x WHERE n <= $3 ORDER BY next_attempt_at, created_at, audit_seq NULLS LAST, id LIMIT $4`,
        [now, WEBHOOK_MAX_ATTEMPTS, PER_ENDPOINT_PER_PASS, PER_ENDPOINT_PER_PASS * ENDPOINTS_PER_PASS],
      )
    ).rows;
    const byEndpoint = new Map<string, string[]>();
    for (const d of due) byEndpoint.set(d.endpoint_id, [...(byEndpoint.get(d.endpoint_id) ?? []), d.id]);
    const groups = [...byEndpoint.values()];
    const sendGroup = async (ids: string[]) => {
      const started = performance.now(); // real time spent, whatever clock the service was given
      for (const id of ids) {
        if (performance.now() - started > WEBHOOK_TIMEOUT_MS) break;
        const result = await this.attempt(id);
        if (result) out[result]++;
        if (result !== 'delivered') break; // keep this address's events in order: the next one waits its turn
      }
    };
    for (let i = 0; i < groups.length; i += ENDPOINTS_AT_ONCE) await Promise.all(groups.slice(i, i + ENDPOINTS_AT_ONCE).map(sendGroup));
    return out;
  }

  /**
   * A delivery whose last allowed attempt was started and never finished (the server stopped in
   * the middle of it) is given up on here, so no delivery is ever attempted more than the maximum.
   */
  private async giveUpInterrupted(now: string): Promise<number> {
    const stuck = (await this.db.query<{ id: string }>(`SELECT id FROM webhook_deliveries WHERE status = 'pending' AND attempts >= $1 AND next_attempt_at <= $2 LIMIT 50`, [WEBHOOK_MAX_ATTEMPTS, now])).rows;
    let n = 0;
    for (const { id } of stuck)
      n += await this.db.tx(async (t) => {
        const d = (await t.query<{ id: string; endpoint_id: string; org_id: string; event_id: string; event_type: string; attempts: number }>(`UPDATE webhook_deliveries SET status = 'failed', last_error = 'interrupted', finished_at = $3 WHERE id = $1 AND status = 'pending' AND attempts >= $2 RETURNING id, endpoint_id, org_id, event_id, event_type, attempts`, [id, WEBHOOK_MAX_ATTEMPTS, now])).rows[0];
        if (!d) return 0;
        await appendAudit(t, { orgId: d.org_id, eventType: 'webhook.delivery_failed', subjectRef: `webhook:${d.endpoint_id}`, actor: 'system:webhooks', payload: { deliveryId: d.id, eventId: d.event_id, eventType: d.event_type, attempts: d.attempts, error: 'interrupted' }, at: now });
        return 1;
      });
    return n;
  }

  /** One attempt at one delivery. Answers null when another worker has it, or its endpoint is gone. */
  private async attempt(deliveryId: string): Promise<'delivered' | 'retrying' | 'failed' | null> {
    const now = this.now();
    // Take the delivery: move its next attempt forward so no other worker sends it meanwhile.
    const taken = (
      await this.db.query<{ id: string; endpoint_id: string; org_id: string; event_id: string; event_type: string; body: string; attempts: number; url: string; secret_version: number }>(
        `UPDATE webhook_deliveries d SET attempts = d.attempts + 1, next_attempt_at = $3 FROM webhook_endpoints e
         WHERE d.id = $1 AND d.status = 'pending' AND d.next_attempt_at <= $2 AND d.attempts < $4 AND e.id = d.endpoint_id AND e.deleted_at IS NULL
         RETURNING d.id, d.endpoint_id, d.org_id, d.event_id, d.event_type, d.body, d.attempts, e.url, e.secret_version`,
        [deliveryId, now.toISOString(), new Date(now.getTime() + LEASE_MS).toISOString(), WEBHOOK_MAX_ATTEMPTS],
      )
    ).rows[0];
    if (!taken) return null;

    const timestamp = Math.floor(now.getTime() / 1000);
    let status: number | null = null;
    let error: string | null = null;
    try {
      // The transport has its own limit; the second one here is in case a transport never answers,
      // so that one address can never stop the worker.
      let guard: ReturnType<typeof setTimeout> | undefined;
      const never = new Promise<never>((_, no) => (guard = setTimeout(() => no(new Error('timeout')), WEBHOOK_TIMEOUT_MS + 5_000)));
      const res = await Promise.race([never, this.opts.transport({
        url: taken.url,
        timeoutMs: WEBHOOK_TIMEOUT_MS,
        body: taken.body,
        headers: {
          'content-type': 'application/json',
          'user-agent': 'StellarOS-Webhooks/1',
          'stellaros-signature': signWebhook(this.secret(taken.endpoint_id, taken.secret_version), timestamp, taken.body),
          'stellaros-event-id': taken.event_id,
          'stellaros-event-type': taken.event_type,
          'stellaros-delivery-id': taken.id,
          'stellaros-delivery-attempt': String(taken.attempts),
        },
      })]).finally(() => clearTimeout(guard));
      status = res.status;
      if (status < 200 || status > 299) error = `http_${status}`;
    } catch (e) {
      // A short code only: an error message can hold the address, and the address can hold a token.
      error = /^[a-z0-9_]{1,40}$/i.test((e as Error).message ?? '') ? (e as Error).message.toLowerCase() : 'network_error';
    }

    const done = this.now().toISOString();
    if (error === null) {
      await this.db.query(`UPDATE webhook_deliveries SET status = 'delivered', delivered_at = $2, finished_at = $2, last_status = $3, last_error = NULL WHERE id = $1 AND status = 'pending'`, [taken.id, done, status]);
      return 'delivered';
    }
    if (taken.attempts >= WEBHOOK_MAX_ATTEMPTS) {
      // The last attempt: give up, and say so in the audit log (in one transaction with the change).
      await this.db.tx(async (t) => {
        const moved = await t.query(`UPDATE webhook_deliveries SET status = 'failed', last_status = $2, last_error = $3, finished_at = $4 WHERE id = $1 AND status = 'pending' RETURNING id`, [taken.id, status, error, done]);
        if (moved.rows.length)
          await appendAudit(t, { orgId: taken.org_id, eventType: 'webhook.delivery_failed', subjectRef: `webhook:${taken.endpoint_id}`, actor: 'system:webhooks', payload: { deliveryId: taken.id, eventId: taken.event_id, eventType: taken.event_type, attempts: taken.attempts, error }, at: done });
      });
      return 'failed';
    }
    const wait = WEBHOOK_BACKOFF_MS[taken.attempts - 1] ?? WEBHOOK_BACKOFF_MS[WEBHOOK_BACKOFF_MS.length - 1]!;
    await this.db.query(`UPDATE webhook_deliveries SET next_attempt_at = $2, last_status = $3, last_error = $4 WHERE id = $1 AND status = 'pending'`, [taken.id, new Date(new Date(done).getTime() + wait).toISOString(), status, error]);
    return 'retrying';
  }
}

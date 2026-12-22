/**
 * Hash-chained audit log (architecture §14.2).
 *
 *   hash_n = SHA-256( prev_hash ‖ canonical_json({ orgId, seq, eventType, subjectRef, actor, payload, at }) )
 *   prev_hash of the first record = 64 zeros
 *
 * The writer runs inside the same database transaction as the state change it records, so a state
 * change without its audit record cannot commit. Writers for one org are serialised by a lock on the
 * org's row (appendAudit). The verifier needs only an export and this file.
 * Payloads hold IDs and hashes, not personal data, so erasing a person's PII does not break the chain.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '@stellaros/explainer';

export const GENESIS = '0'.repeat(64);

export interface AuditInput {
  orgId: string;
  eventType: string;
  subjectRef: string;
  /** "person:<uuid>", "apikey:<prefix>", "system:<service>". Never a display name. */
  actor: string;
  payload: Record<string, unknown>;
  at: string; // ISO timestamp, supplied by the caller's clock
}

export interface AuditRecord extends AuditInput {
  seq: number;
  prevHash: string;
  hash: string;
}

export function hashRecord(prevHash: string, r: Omit<AuditRecord, 'hash' | 'prevHash'>): string {
  const body = canonicalJson({ orgId: r.orgId, seq: r.seq, eventType: r.eventType, subjectRef: r.subjectRef, actor: r.actor, payload: r.payload, at: r.at });
  return createHash('sha256').update(prevHash).update(body).digest('hex');
}

/** Minimal DB surface needed by the writer (matches @stellaros/db's Db). */
export interface AuditDb {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Append one record. MUST be called inside the transaction that performs the audited change.
 *
 * Appends for one org run one at a time: the org's row is locked until the transaction ends, so the
 * next writer reads the head only after this record is committed (or rolled back). Locking the last
 * audit row instead would lock nothing for an org with no records yet, and two first writes would
 * both take seq 1; the loser's transaction would then be aborted, too late to retry. NO KEY UPDATE
 * is the weakest lock that excludes another writer: rows that merely reference the org (memberships,
 * wallets, these records) take a KEY SHARE lock, which it does not block. A transaction that writes
 * to several orgs must append in a fixed order (sorted org id) so two of them cannot deadlock.
 */
export async function appendAudit(db: AuditDb, input: AuditInput): Promise<AuditRecord> {
  const org = await db.query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [input.orgId]);
  if (!org.rows.length) throw new Error(`audit: unknown org ${input.orgId}`);
  // Read after the lock: in READ COMMITTED each statement sees what was committed before it began.
  const last = await db.query<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_records WHERE org_id = $1 ORDER BY seq DESC LIMIT 1', [input.orgId]);
  const prevHash = last.rows[0]?.hash ?? GENESIS;
  const seq = (last.rows[0]?.seq ?? 0) + 1;
  const record: AuditRecord = { ...input, seq, prevHash, hash: '' };
  record.hash = hashRecord(prevHash, record);
  await db.query(
    `INSERT INTO audit_records (org_id, seq, prev_hash, hash, event_type, subject_ref, actor, payload, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [record.orgId, record.seq, record.prevHash, record.hash, record.eventType, record.subjectRef, record.actor, JSON.stringify(record.payload), record.at],
  );
  return record;
}

export type VerifyResult = { ok: true; count: number; head: string } | { ok: false; brokenAt: number; reason: string };

/** Verify an exported chain (records of one org, any order). */
export function verifyChain(records: AuditRecord[]): VerifyResult {
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  let prev = GENESIS;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]!;
    if (r.seq !== i + 1) return { ok: false, brokenAt: r.seq, reason: `expected seq ${i + 1}, found ${r.seq} (missing or duplicated record)` };
    if (r.prevHash !== prev) return { ok: false, brokenAt: r.seq, reason: 'prev_hash does not match the previous record' };
    if (hashRecord(prev, r) !== r.hash) return { ok: false, brokenAt: r.seq, reason: 'record content does not match its hash (altered)' };
    prev = r.hash;
  }
  return { ok: true, count: sorted.length, head: prev };
}

type Row = { org_id: string; seq: number; prev_hash: string; hash: string; event_type: string; subject_ref: string; actor: string; payload: Record<string, unknown>; at: string | Date };

/** Read an org's chain from the database in export form. */
export async function readChain(db: AuditDb, orgId: string): Promise<AuditRecord[]> {
  const { rows } = await db.query<Row>('SELECT * FROM audit_records WHERE org_id = $1 ORDER BY seq', [orgId]);
  return rows.map(toRecord);
}

/** One page of an org's chain: the records after sequence number `after`, oldest first, at most `limit`. */
export async function readChainPage(db: AuditDb, orgId: string, after: number, limit: number): Promise<AuditRecord[]> {
  const { rows } = await db.query<Row>('SELECT * FROM audit_records WHERE org_id = $1 AND seq > $2 ORDER BY seq LIMIT $3', [orgId, after, limit]);
  return rows.map(toRecord);
}

/** Where an org's chain ends: how many records it has and the hash of the last one (64 zeros for none). */
export async function readHead(db: AuditDb, orgId: string): Promise<{ count: number; head: string }> {
  const { rows } = await db.query<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_records WHERE org_id = $1 ORDER BY seq DESC LIMIT 1', [orgId]);
  return rows[0] ? { count: rows[0].seq, head: rows[0].hash } : { count: 0, head: GENESIS };
}

function toRecord(r: Row): AuditRecord {
  return {
    orgId: r.org_id,
    seq: r.seq,
    prevHash: r.prev_hash,
    hash: r.hash,
    eventType: r.event_type,
    subjectRef: r.subject_ref,
    actor: r.actor,
    payload: r.payload,
    at: r.at instanceof Date ? r.at.toISOString() : r.at,
  };
}

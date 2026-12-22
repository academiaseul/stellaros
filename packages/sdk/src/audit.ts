/**
 * The audit chain's check, run on your machine:
 *
 *   hash_n = SHA-256( prev_hash ‖ canonical_json({ orgId, seq, eventType, subjectRef, actor, payload, at }) )
 *   prev_hash of the first record = 64 zeros
 *
 * The same rule as the server's own verifier (packages/audit); a test compares the two on real
 * chains. It shows that the records you were given are consistent with each other: none altered,
 * none missing in the middle. It cannot show that the server gave you its latest records; keep the
 * `{ count, head }` of one check for the next: `verifyAuditChain(wholeChain, { after })` for a whole
 * chain, `verifyAuditChain(newRecords, { from })` for only the records that follow (which is what
 * `audit.verify({ after })` returns).
 */
import { createHash } from 'node:crypto';
import type { AuditRecord, ChainCheck } from './types.js';

const GENESIS = '0'.repeat(64);

/** JSON with object keys sorted and `undefined` left out, so the same value always gives the same text. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function hashRecord(prevHash: string, r: AuditRecord): string {
  const body = canonicalJson({ orgId: r.orgId, seq: r.seq, eventType: r.eventType, subjectRef: r.subjectRef, actor: r.actor, payload: r.payload, at: r.at });
  return createHash('sha256').update(prevHash).update(body).digest('hex');
}

/**
 * Check a whole chain (the records of one organisation, in any order).
 *
 * `after`: what an earlier check returned (`{ count, head }`). The chain must then still contain
 * that record with that hash, which shows that nothing you saw before was rewritten or dropped.
 *
 * `from`: check only a continuation. `records` are then the ones that follow an earlier check
 * (`{ count, head }`): the first must be number `count + 1` and name `head` as the hash before it.
 * The result counts the whole chain, the part checked earlier included.
 */
export function verifyAuditChain(records: AuditRecord[], opts: { after?: { count: number; head: string }; from?: { count: number; head: string } } = {}): ChainCheck {
  if (!Array.isArray(records)) return { ok: false, brokenAt: 0, reason: 'not a list of records' };
  for (let i = 0; i < records.length; i++) {
    const r = records[i] as Partial<AuditRecord> | null | undefined;
    if (r === null || typeof r !== 'object' || !Number.isInteger(r.seq) || typeof r.hash !== 'string' || typeof r.prevHash !== 'string') return { ok: false, brokenAt: 0, reason: 'an entry is not an audit record' };
  }
  const after = opts.after;
  if (after !== undefined) {
    // A broken reference must not pass as "nothing to compare with".
    const usable = after !== null && typeof after === 'object' && Number.isInteger(after.count) && after.count >= 0 && typeof after.head === 'string' && (after.count > 0 || after.head === GENESIS);
    if (!usable) return { ok: false, brokenAt: 0, reason: 'after must be the { count, head } an earlier check returned' };
  }
  const from = opts.from;
  if (from !== undefined) {
    const usable = from !== null && typeof from === 'object' && Number.isInteger(from.count) && from.count >= 0 && typeof from.head === 'string' && /^[0-9a-f]{64}$/.test(from.head) && (from.count > 0 || from.head === GENESIS);
    if (!usable || after !== undefined) return { ok: false, brokenAt: 0, reason: 'from must be the { count, head } an earlier check returned, and is not used together with after' };
  }
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  const orgId = sorted[0]?.orgId;
  const start = from?.count ?? 0;
  let prev = from?.head ?? GENESIS;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]!;
    if (r.seq !== start + i + 1) return { ok: false, brokenAt: r.seq, reason: `expected seq ${start + i + 1}, found ${r.seq} (missing or duplicated record)` };
    if (r.orgId !== orgId) return { ok: false, brokenAt: r.seq, reason: 'record belongs to another organisation' };
    if (r.prevHash !== prev) return { ok: false, brokenAt: r.seq, reason: 'prev_hash does not match the previous record' };
    if (hashRecord(prev, r) !== r.hash) return { ok: false, brokenAt: r.seq, reason: 'record content does not match its hash (altered)' };
    prev = r.hash;
  }
  if (after && after.count > 0) {
    const kept = sorted[after.count - 1];
    if (!kept) return { ok: false, brokenAt: sorted.length + 1, reason: `the chain is shorter than before: ${sorted.length} records, was ${after.count}` };
    if (kept.hash !== after.head) return { ok: false, brokenAt: after.count, reason: 'the chain no longer contains the head seen before (history was rewritten)' };
  }
  return { ok: true, count: start + sorted.length, head: prev };
}

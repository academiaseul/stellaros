/**
 * Sequence lanes (architecture §7.4; protocol behaviour confirmed by SPIKE-2 on testnet).
 *
 * A round's transaction gets seqNum = base + slot and the precondition minSeqNum = base. It is
 * valid while base ≤ account.seq < base + slot. Consequences encoded here:
 *  - gaps are fine (cancelled/expired slots don't block later ones);
 *  - submitting slot k makes every open slot j ≤ k invalid (they become STALE);
 *  - so the submitter prefers ascending order, waiting a bounded time for lower open slots.
 *
 * Until SPIKE-3/7 confirm devices and wallets handle preconditions, use maxOpen = 1.
 */

export interface Lane {
  base: bigint;
  maxOpen: number;
  /** Slots currently held by open rounds (1-based offsets from base). */
  open: Map<number, { roundId: string; openedAt: number; thresholdMetAt?: number }>;
  /** Highest slot ever handed out since the last reset (slots are never reused). */
  highWater: number;
}

export function newLane(base: bigint, maxOpen = 1): Lane {
  return { base, maxOpen, open: new Map(), highWater: 0 };
}

export class LaneFullError extends Error {
  constructor() {
    super('all lane slots for this vault are in use; queue the proposal for the next round');
    this.name = 'LaneFullError';
  }
}

/** Reserve the next slot for a round. Returns the transaction's seqNum and minSeqNum. */
export function reserve(lane: Lane, roundId: string, now: number): { slot: number; seq: bigint; minSeq: bigint } {
  if (lane.open.size >= lane.maxOpen) throw new LaneFullError();
  const slot = lane.highWater + 1;
  lane.highWater = slot;
  lane.open.set(slot, { roundId, openedAt: now });
  return { slot, seq: lane.base + BigInt(slot), minSeq: lane.base };
}

export function release(lane: Lane, slot: number): void {
  lane.open.delete(slot);
}

export function markThresholdMet(lane: Lane, slot: number, now: number): void {
  const s = lane.open.get(slot);
  if (s) s.thresholdMetAt = now;
}

export type SubmitDecision =
  | { action: 'submit'; invalidates: string[] }
  | { action: 'wait'; reason: string; until: number };

/**
 * Decide whether a threshold-met round may be submitted now. It may if no lower slot is still
 * open, or if it has waited `maxWaitMs` for them, in which case those lower rounds become STALE.
 */
export function submitDecision(lane: Lane, slot: number, now: number, maxWaitMs: number): SubmitDecision {
  const me = lane.open.get(slot);
  if (!me?.thresholdMetAt) throw new Error(`slot ${slot} is not threshold-met`);
  const lower = [...lane.open].filter(([s]) => s < slot).map(([, v]) => v.roundId);
  if (lower.length === 0) return { action: 'submit', invalidates: [] };
  const until = me.thresholdMetAt + maxWaitMs;
  if (now < until) return { action: 'wait', reason: `${lower.length} earlier round(s) on this vault are still collecting signatures`, until };
  return { action: 'submit', invalidates: lower };
}

/** After any transaction lands, re-read the chain sequence: open slots at or below it are STALE. */
export function staleAfterChainSeq(lane: Lane, accountSeq: bigint): string[] {
  return [...lane.open].filter(([s]) => lane.base + BigInt(s) <= accountSeq).map(([, v]) => v.roundId);
}

/** Reset the base when no rounds are open (re-read from chain). */
export function resetIfIdle(lane: Lane, chainSeq: bigint): boolean {
  if (lane.open.size > 0) return false;
  lane.base = chainSeq;
  lane.highWater = 0;
  return true;
}

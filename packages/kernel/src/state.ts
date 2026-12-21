/**
 * Proposal state machine (architecture §6.3). Pure: given a state and an event, returns the next
 * state or throws. The kernel is the only caller; every transition is audited by the caller in the
 * same database transaction.
 *
 * Safety properties (property-tested):
 *  - SUBMITTED is reachable only from READY_TO_SUBMIT, which is reachable only from SIGNING via
 *    THRESHOLD_MET. Nothing reaches the network without the required signatures.
 *  - Terminal states never change.
 *  - An EDIT returns to DRAFT, so collected signatures are void (they belong to the old revision).
 *  - A SUBMITTED proposal leaves SUBMITTED only on what the chain shows: confirmed, failed, or
 *    (NEVER_APPLIED, SEQUENCE_CONSUMED_ELSEWHERE) proof that the transaction can no longer apply.
 */

export const STATES = [
  'DRAFT',
  'VALIDATING',
  'RISK_CHECK',
  'HELD',
  'BUILT',
  'AWAITING_REVIEW',
  'SIGNING',
  'READY_TO_SUBMIT',
  'SUBMITTED',
  'CONFIRMED',
  'FAILED_ONCHAIN',
  'BLOCKED',
  'REJECTED',
  'EXPIRED',
  'STALE',
  'CANCELLED',
] as const;
export type ProposalState = (typeof STATES)[number];

export const TERMINAL: ReadonlySet<ProposalState> = new Set(['CONFIRMED', 'FAILED_ONCHAIN', 'BLOCKED', 'REJECTED', 'EXPIRED', 'CANCELLED']);

export type ProposalEvent =
  | { type: 'SUBMIT_FOR_VALIDATION' }
  | { type: 'VALIDATION_PASSED' }
  | { type: 'VALIDATION_FAILED'; reason: string }
  | { type: 'RISK_PASSED' }
  | { type: 'RISK_HOLD'; reason: string }
  | { type: 'RISK_BLOCKED'; reason: string }
  | { type: 'HOLD_RELEASED'; by: string }
  | { type: 'BUILT' }
  | { type: 'REVIEW_COMPLETE' }
  | { type: 'ROUND_OPENED' }
  | { type: 'THRESHOLD_MET' }
  | { type: 'APPROVER_REJECTED'; by: string }
  | { type: 'ROUND_EXPIRED' }
  | { type: 'SEQUENCE_CONSUMED_ELSEWHERE' }
  /**
   * A submitted transaction that the network never applied, and never can: its time limit (max_time)
   * has passed by a safety margin, and fresh chain reads show the vault's sequence number still
   * below the transaction's, so it did not run. Nothing was paid.
   */
  | { type: 'NEVER_APPLIED' }
  | { type: 'REBUILT' }
  | { type: 'SUBMITTED' }
  | { type: 'CONFIRMED_ONCHAIN'; ledger: number }
  | { type: 'FAILED_ONCHAIN'; reason: string }
  | { type: 'EDITED' }
  | { type: 'CANCELLED'; by: string };

type EventType = ProposalEvent['type'];

const TABLE: Partial<Record<ProposalState, Partial<Record<EventType, ProposalState>>>> = {
  DRAFT: { SUBMIT_FOR_VALIDATION: 'VALIDATING' },
  VALIDATING: { VALIDATION_PASSED: 'RISK_CHECK', VALIDATION_FAILED: 'BLOCKED' },
  RISK_CHECK: { RISK_PASSED: 'BUILT', RISK_HOLD: 'HELD', RISK_BLOCKED: 'BLOCKED' },
  HELD: { HOLD_RELEASED: 'BUILT' },
  BUILT: { REVIEW_COMPLETE: 'AWAITING_REVIEW' },
  AWAITING_REVIEW: { ROUND_OPENED: 'SIGNING' },
  SIGNING: {
    THRESHOLD_MET: 'READY_TO_SUBMIT',
    APPROVER_REJECTED: 'REJECTED',
    ROUND_EXPIRED: 'EXPIRED',
    SEQUENCE_CONSUMED_ELSEWHERE: 'STALE',
  },
  READY_TO_SUBMIT: { SUBMITTED: 'SUBMITTED', SEQUENCE_CONSUMED_ELSEWHERE: 'STALE', ROUND_EXPIRED: 'EXPIRED' },
  STALE: { REBUILT: 'AWAITING_REVIEW' },
  // The outcome of a submission can be unknown (the submit call failed, or the process stopped
  // after "enough signatures"). The worker then resolves it by hash. If the hash never shows up:
  //  - NEVER_APPLIED → EXPIRED: safe, because past max_time the network refuses the transaction,
  //    and the unused sequence number proves it did not run before;
  //  - SEQUENCE_CONSUMED_ELSEWHERE → STALE: another transaction used the sequence number, so this
  //    one can never run. Before any REBUILT after this, check the vault's full history: an RPC
  //    keeps only recent transactions, so a hash it does not know may still have landed long ago.
  SUBMITTED: { CONFIRMED_ONCHAIN: 'CONFIRMED', FAILED_ONCHAIN: 'FAILED_ONCHAIN', NEVER_APPLIED: 'EXPIRED', SEQUENCE_CONSUMED_ELSEWHERE: 'STALE' },
};

/** States where a Preparer/Admin may still edit or cancel. Once SUBMITTED, only the chain decides. */
const EDITABLE: ReadonlySet<ProposalState> = new Set(['DRAFT', 'HELD', 'BUILT', 'AWAITING_REVIEW', 'SIGNING', 'STALE']);
const CANCELLABLE: ReadonlySet<ProposalState> = new Set([...EDITABLE, 'VALIDATING', 'RISK_CHECK', 'READY_TO_SUBMIT']);

export class TransitionError extends Error {
  constructor(
    readonly from: ProposalState,
    readonly event: EventType,
  ) {
    super(`illegal transition: ${event} in state ${from}`);
    this.name = 'TransitionError';
  }
}

export function next(state: ProposalState, event: ProposalEvent): ProposalState {
  if (TERMINAL.has(state)) throw new TransitionError(state, event.type);
  if (event.type === 'EDITED') {
    if (EDITABLE.has(state)) return 'DRAFT';
    throw new TransitionError(state, event.type);
  }
  if (event.type === 'CANCELLED') {
    if (CANCELLABLE.has(state)) return 'CANCELLED';
    throw new TransitionError(state, event.type);
  }
  const to = TABLE[state]?.[event.type];
  if (!to) throw new TransitionError(state, event.type);
  return to;
}

/** Whether signatures collected in `state` are still valid for the current revision. */
export function signaturesValidIn(state: ProposalState): boolean {
  return state === 'SIGNING' || state === 'READY_TO_SUBMIT' || state === 'SUBMITTED' || state === 'CONFIRMED' || state === 'FAILED_ONCHAIN';
}

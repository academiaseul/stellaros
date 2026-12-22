/**
 * What the API answers with, as TypeScript types. Written by hand from docs/API.md; a test in
 * apps/api runs this client against the real server code and compares each answer's fields with
 * the fields of these interfaces (its lists are tied to them by the compiler).
 *
 * Amounts are decimal strings everywhere ("12.5"), never numbers.
 */

/** A string the server may extend: the known values, and any other string from a newer server. */
type Open<T extends string> = T | (string & {});

export type ProposalState = Open<
  'DRAFT' | 'VALIDATING' | 'RISK_CHECK' | 'HELD' | 'BUILT' | 'AWAITING_REVIEW' | 'SIGNING' | 'READY_TO_SUBMIT' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED_ONCHAIN' | 'BLOCKED' | 'REJECTED' | 'EXPIRED' | 'STALE' | 'CANCELLED'
>;
/** States a proposal never leaves. */
export const FINAL_STATES: readonly string[] = ['CONFIRMED', 'FAILED_ONCHAIN', 'BLOCKED', 'REJECTED', 'EXPIRED', 'CANCELLED'];
/**
 * STALE: the vault's sequence number was used by another transaction, so this payment's transaction
 * can no longer run and nothing was paid. The server has no step that rebuilds it yet, so waiting
 * longer changes nothing: `payments.waitUntilFinal` returns on it too.
 */
export const SETTLED_STATES: readonly string[] = [...FINAL_STATES, 'STALE'];

export type RoundState = Open<'open' | 'threshold_met' | 'submitted' | 'confirmed' | 'failed' | 'stale' | 'expired' | 'cancelled' | 'rejected'>;

/** The asset to pay: XLM, or a code with its issuer's account. */
export type Asset = { code: 'XLM' } | { code: string; issuer: string };

export interface ProposeInput {
  /** The vault to pay from (an id from `vaults.list()`). */
  walletId: string;
  /** The destination account (G… or M…). */
  destination: string;
  asset: Asset;
  /** A decimal string such as "12.5". A number is refused: floats cannot hold money exactly. */
  amount: string;
  /** Text memo, at most 28 bytes. */
  memo?: string;
  /**
   * 8 to 128 characters that name this payment in YOUR system (an invoice or payout id is ideal).
   * Sending the same key again with the same payment, from the same API key, answers with the same
   * proposal and never makes a second payment; any other reuse is refused with IDEMPOTENCY_KEY_REUSED.
   * Store it before you call, so a crash and a retry reuse it.
   */
  idempotencyKey: string;
}

/** One operation of the transaction, in plain language. */
export interface OperationExplanation {
  index: number;
  type: string;
  /** One sentence: full addresses, asset code and issuer, exact amounts. */
  summary: string;
  fields: Record<string, unknown>;
  fullyExplained: boolean;
  [key: string]: unknown;
}
export interface ExplanationWarning {
  code: string;
  severity: Open<'info' | 'caution' | 'danger'>;
  message: string;
  opIndex?: number;
}
/** What the transaction does, computed by the Explainer from the transaction's exact bytes. */
export interface Explanation {
  version: string;
  network: string;
  txHash: string;
  operations: OperationExplanation[];
  warnings: ExplanationWarning[];
  /** "partial": some effect could not be explained. */
  completeness: Open<'full' | 'partial'>;
  [key: string]: unknown;
}

export interface ProposedPayment {
  proposalId: string;
  state: ProposalState;
  explanation: Explanation;
  /** SHA-256 of the explanation's canonical JSON. */
  explanationHash: string;
  /** The signing round, or null when the proposal was blocked. */
  roundId: string | null;
  /** Present when the same idempotency key was sent before. */
  roundState?: RoundState | null;
}

export interface Proposal {
  proposalId: string;
  state: ProposalState;
  explanation?: Explanation;
  explanationHash?: string;
  roundId: string | null;
  roundState: RoundState | null;
}

export interface ProposalSummary {
  proposalId: string;
  state: ProposalState;
  createdAt: string;
  walletId: string;
  /** The vault's Stellar account. */
  vault: string;
  amount: string | null;
  /** Asset code. */
  asset: string | null;
  destination: string | null;
  memo: string | null;
  roundId: string | null;
  roundState: RoundState | null;
  /** Signatures collected in the latest round. */
  signatures: number;
  needsMe: boolean;
}

export interface VaultSigner {
  key: string;
  weight: number;
  displayName: string | null;
  deviceClass: string | null;
  declared: boolean;
}
export interface Vault {
  walletId: string;
  purpose: Open<'reserve' | 'operating' | 'ramp_gateway'>;
  /** The vault's Stellar account. */
  address: string;
  /** `read_only`: it fails the safety rules now and takes no new payments. */
  status: Open<'active' | 'read_only'>;
  importedStatus: string;
  thresholds: { low: number; medium: number; high: number };
  signers: VaultSigner[];
  ledger: number;
  findings: unknown[];
  unknownKeys: string[];
  reliesOnDeclared: string[];
}

export interface AuditRecord {
  orgId: string;
  seq: number;
  prevHash: string;
  hash: string;
  eventType: string;
  subjectRef: string;
  /** `person:<id>`, `apikey:<prefix>` or `system:<service>`. */
  actor: string;
  payload: Record<string, unknown>;
  at: string;
}
export type ChainCheck = { ok: true; count: number; head: string } | { ok: false; brokenAt: number; reason: string };
export interface AuditTrail {
  /** Every record, oldest first. */
  records: AuditRecord[];
  /** The SERVER's check of its own chain. `audit.verify()` repeats the check on your machine. */
  verification: ChainCheck;
  /** Where the server says its chain ends: the number of records and the hash of the last one. */
  head: { count: number; head: string };
}
/** One page of the audit log (`audit.page`). The server does not check the chain for a page. */
export interface AuditPage {
  /** The records after the sequence number asked for, oldest first. */
  records: AuditRecord[];
  /** Where the server says its chain ends: the number of records and the hash of the last one. */
  head: { count: number; head: string };
}

export type WebhookEventType = Open<
  'proposal.created' | 'round.opened' | 'signature.added' | 'round.submitted' | 'round.failed' | 'round.rejected' | 'round.cancelled' | 'round.expired' | 'round.stale' | 'transaction.confirmed' | 'transaction.failed' | 'webhook.test'
>;
export interface WebhookEvent {
  /** The same on every retry: use it to ignore an event you already handled. */
  id: string;
  type: WebhookEventType;
  createdAt: string;
  orgId: string;
  /** The audit record the event was read from; null for `webhook.test`. `seq` only grows: order by it. */
  audit: { seq: number; hash: string } | null;
  actor: string;
  data: {
    proposalId?: string;
    roundId?: string;
    proposalState?: ProposalState;
    txHash?: string;
    ledger?: number;
    code?: string;
    publicKey?: string;
    outcome?: string;
  };
}

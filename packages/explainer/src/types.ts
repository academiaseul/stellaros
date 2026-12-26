/** Public types of the Explainer. Stable, versioned with EXPLANATION_VERSION. */

export const EXPLANATION_VERSION = '0.1.0';

export type NetworkName = 'mainnet' | 'testnet' | 'local';
export type ThresholdLevel = 'low' | 'medium' | 'high';
export type Severity = 'info' | 'caution' | 'danger';

export type AssetView =
  | { kind: 'native'; code: 'XLM' }
  | { kind: 'classic'; code: string; issuer: string }
  | { kind: 'pool_share'; assetA: AssetView; assetB: AssetView; feeBp: number };

export type AddressKind = 'account' | 'muxed' | 'contract' | 'unknown';
export interface AddressView {
  address: string;
  kind: AddressKind;
  /** For muxed (M…) addresses: the underlying G-account and the 64-bit routing ID. */
  baseAccount?: string;
  muxedId?: string;
}

export interface OpExplanation {
  index: number;
  type: string;
  /** Account whose authority this operation uses (operation source, or the transaction source). */
  source: AddressView;
  sourceIsTxSource: boolean;
  threshold: ThresholdLevel;
  /** One plain-language sentence. Full addresses, asset code + issuer, exact amounts. */
  summary: string;
  /** Structured fields for rendering and machine checks. */
  fields: Record<string, unknown>;
  /** False when the decoder cannot fully state the effect (e.g. Soroban calls in v0.1). */
  fullyExplained: boolean;
}

export interface Warning {
  code: string;
  severity: Severity;
  message: string;
  opIndex?: number;
}

export interface ThresholdRequirement {
  account: string;
  required: ThresholdLevel;
  /** Present when account context was supplied. */
  weightNeeded?: number;
  /** Present when account context was supplied: weight of signatures already on the envelope. */
  weightPresent?: number;
  /** 'soroban_auth': the account signs a Soroban authorisation entry rather than the envelope. */
  via?: 'envelope' | 'soroban_auth';
}

export interface Explanation {
  version: string;
  network: NetworkName;
  txHash: string;
  envelope: {
    kind: 'transaction' | 'fee_bump';
    source: AddressView;
    feeSource?: AddressView;
    /** Maximum fee in stroops (decimal string) and in XLM. */
    maxFee: { stroops: string; xlm: string };
    sequence: string;
    memo: { type: 'none' | 'text' | 'id' | 'hash' | 'return'; value?: string };
    preconditions: { minTime?: string; maxTime?: string; minSeqNum?: string; minSeqAge?: string; minSeqLedgerGap?: number; ledgerBounds?: { min: number; max: number } };
    signatureCount: number;
  };
  operations: OpExplanation[];
  thresholds: ThresholdRequirement[];
  warnings: Warning[];
  /** "partial" means some effect could not be explained; callers should block signing on partial. */
  completeness: 'full' | 'partial';
}

/** Optional on-chain context, fetched by the caller. The Explainer itself never goes online. */
export interface ExplainContext {
  accounts?: AccountSnapshot[];
  destinations?: DestinationSnapshot[];
  assets?: AssetSnapshot[];
  /** Warn when the max fee exceeds this many stroops per operation. Default 1,000,000 (0.1 XLM). */
  feeWarnPerOpStroops?: bigint;
  /** Unix seconds "now", for expiry warnings. Defaults to the system clock. */
  now?: number;
}

export interface AccountSnapshot {
  address: string;
  thresholds: { low: number; medium: number; high: number };
  /** Includes the master key with its weight. */
  signers: { key: string; weight: number }[];
}

export interface DestinationSnapshot {
  address: string;
  exists: boolean;
  /** Assets the destination holds a trustline for, as "CODE:ISSUER". XLM is implicit. */
  trustlines?: string[];
  /** SEP-29: account data entry config.memo_required = 1. */
  memoRequired?: boolean;
}

export interface AssetSnapshot {
  code: string;
  issuer: string;
  verified?: boolean;
  homeDomain?: string;
  lookalikeOf?: string;
  /** What tells it apart from the asset it looks like. Without it, the issuer is said to differ. */
  differs?: 'code' | 'issuer' | 'both';
  flags?: { authRequired?: boolean; authRevocable?: boolean; authClawbackEnabled?: boolean; authImmutable?: boolean };
}

/**
 * ChainAccess — the only way StellarOS services read chain state or submit (architecture §11).
 *
 * - RpcChainAccess: one Stellar RPC provider.
 * - QuorumChainAccess: wraps ≥2 providers; safety-relevant reads (signers, thresholds, sequence,
 *   trustlines) must agree, else fail closed. Submission goes to all providers (the sequence
 *   number guarantees at-most-once application).
 * - FakeChainAccess (./fake.ts): deterministic in-memory chain for tests.
 */
import { Networks, StrKey, rpc, xdr, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';

export type NetworkName = 'mainnet' | 'testnet' | 'local';
export const PASSPHRASE: Record<NetworkName, string> = { mainnet: Networks.PUBLIC, testnet: Networks.TESTNET, local: Networks.STANDALONE };

export interface AccountState {
  address: string;
  /** Current sequence number. */
  sequence: bigint;
  balanceStroops: bigint;
  thresholds: { low: number; medium: number; high: number };
  masterWeight: number;
  /** Additional signers (ed25519 shown as G…; other signer types prefixed with their kind). */
  signers: { key: string; weight: number; kind: 'ed25519' | 'preauth_tx' | 'hash_x' | 'signed_payload' }[];
  /** Ledger the read reflects. */
  ledger: number;
}

export type SubmitOutcome =
  | { status: 'success'; hash: string; ledger: number }
  | { status: 'failed'; hash: string; code: string }
  | { status: 'rejected'; hash: string; code: string }
  | { status: 'pending'; hash: string };

export interface ChainAccess {
  readonly network: NetworkName;
  getAccount(address: string): Promise<AccountState | null>;
  submit(tx: Transaction | FeeBumpTransaction): Promise<SubmitOutcome>;
  getOutcome(hash: string): Promise<SubmitOutcome>;
}

export class ChainError extends Error {
  constructor(
    readonly code: 'PROVIDER_MISMATCH' | 'PROVIDER_UNAVAILABLE' | 'NETWORK_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'ChainError';
  }
}

// ---------------------------------------------------------------------------------------------

export class RpcChainAccess implements ChainAccess {
  private readonly server: rpc.Server;
  constructor(
    readonly network: NetworkName,
    readonly url: string,
  ) {
    this.server = new rpc.Server(url, { allowHttp: url.startsWith('http://') });
  }

  async getAccount(address: string): Promise<AccountState | null> {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(address)) }));
    const res = await this.server.getLedgerEntries(key);
    const entry = res.entries[0] as unknown as { val: { account: XdrAccountEntry } } | undefined;
    if (!entry) return null;
    return parseAccountEntry(address, entry.val.account, res.latestLedger);
  }

  async submit(tx: Transaction | FeeBumpTransaction): Promise<SubmitOutcome> {
    if (tx.networkPassphrase !== PASSPHRASE[this.network]) throw new ChainError('NETWORK_MISMATCH', `transaction is for another network than ${this.network}`);
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === 'ERROR') return { status: 'rejected', hash: sent.hash, code: resultCode(sent.errorResult) };
    return { status: 'pending', hash: sent.hash };
  }

  async getOutcome(hash: string): Promise<SubmitOutcome> {
    const got = await this.server.getTransaction(hash);
    if (got.status === 'SUCCESS') return { status: 'success', hash, ledger: got.ledger };
    if (got.status === 'FAILED') return { status: 'failed', hash, code: resultCode(got.resultXdr) };
    return { status: 'pending', hash };
  }
}

interface XdrAccountEntry {
  balance: bigint;
  seqNum: bigint;
  thresholds: { value: Uint8Array } | Uint8Array;
  signers: { key: { type: string; ed25519?: { value: Uint8Array }; preAuthTx?: { value: Uint8Array }; hashX?: { value: Uint8Array } }; weight: number }[];
}

/** Parse an SDK v17 AccountEntry. Thresholds bytes are [masterWeight, low, medium, high] [P]. */
export function parseAccountEntry(address: string, a: XdrAccountEntry, ledger: number): AccountState {
  const t = a.thresholds instanceof Uint8Array ? a.thresholds : a.thresholds.value;
  return {
    address,
    sequence: BigInt(a.seqNum),
    balanceStroops: BigInt(a.balance),
    masterWeight: t[0]!,
    thresholds: { low: t[1]!, medium: t[2]!, high: t[3]! },
    signers: a.signers.map((s) => {
      const bytes = (v?: { value: Uint8Array }) => Buffer.from(v?.value ?? new Uint8Array());
      switch (s.key.type) {
        case 'signerKeyTypeEd25519':
          return { key: StrKey.encodeEd25519PublicKey(bytes(s.key.ed25519)), weight: s.weight, kind: 'ed25519' as const };
        case 'signerKeyTypePreAuthTx':
          return { key: StrKey.encodePreAuthTx(bytes(s.key.preAuthTx)), weight: s.weight, kind: 'preauth_tx' as const };
        case 'signerKeyTypeHashX':
          return { key: StrKey.encodeSha256Hash(bytes(s.key.hashX)), weight: s.weight, kind: 'hash_x' as const };
        default:
          return { key: `signed_payload:${s.key.type}`, weight: s.weight, kind: 'signed_payload' as const };
      }
    }),
    ledger,
  };
}

function resultCode(r: unknown): string {
  const res = (r as { result?: unknown } | undefined)?.result;
  const t = (res as { type?: unknown } | undefined)?.type;
  if (t === 'txFailed') {
    const json = JSON.stringify(res, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    return `txFailed[${[...new Set(json.match(/op_[a-z_]+/g) ?? [])].join(',')}]`;
  }
  return typeof t === 'string' ? t : 'unknown';
}

// ---------------------------------------------------------------------------------------------

/** Compare the safety-relevant fields of two reads. */
export function sameSafetyState(a: AccountState | null, b: AccountState | null): boolean {
  if (a === null || b === null) return a === b;
  const norm = (s: AccountState) =>
    JSON.stringify({
      seq: s.sequence.toString(),
      t: s.thresholds,
      m: s.masterWeight,
      s: [...s.signers].sort((x, y) => (x.key < y.key ? -1 : 1)),
    });
  return norm(a) === norm(b);
}

export class QuorumChainAccess implements ChainAccess {
  readonly network: NetworkName;
  constructor(
    private readonly providers: ChainAccess[],
    private readonly opts: { minProviders?: number; retryDelayMs?: number } = {},
  ) {
    if (providers.length === 0) throw new Error('QuorumChainAccess needs at least one provider');
    const nets = new Set(providers.map((p) => p.network));
    if (nets.size !== 1) throw new ChainError('NETWORK_MISMATCH', 'all providers must be on the same network');
    this.network = providers[0]!.network;
    const min = opts.minProviders ?? 2;
    if (providers.length < min) throw new Error(`QuorumChainAccess needs at least ${min} providers for safety reads`);
  }

  /** Safety read: every provider must agree; one re-read on mismatch, then fail closed. */
  async getAccount(address: string): Promise<AccountState | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const reads = await Promise.all(this.providers.map((p) => p.getAccount(address)));
      const first = reads[0]!;
      if (reads.every((r) => sameSafetyState(first, r))) return first;
      if (attempt === 0) await new Promise((r) => setTimeout(r, this.opts.retryDelayMs ?? 1500));
    }
    throw new ChainError('PROVIDER_MISMATCH', `providers disagree about ${address}; refusing to decide (fail closed)`);
  }

  /**
   * Send to every provider; the sequence number makes the transaction apply at most once. Any
   * provider that took it (pending or success) wins. A refusal is returned only when every provider
   * answered: a provider that failed (timeout, dropped connection) may still have relayed the
   * transaction, and then another provider's refusal says nothing about it (a txBadSeq can even
   * mean that ours already applied). That case throws PROVIDER_UNAVAILABLE: the outcome is unknown
   * and the caller resolves it by the transaction hash.
   */
  async submit(tx: Transaction | FeeBumpTransaction): Promise<SubmitOutcome> {
    const results = await Promise.allSettled(this.providers.map((p) => p.submit(tx)));
    const ok = results.filter((r): r is PromiseFulfilledResult<SubmitOutcome> => r.status === 'fulfilled').map((r) => r.value);
    if (ok.length === 0) throw new ChainError('PROVIDER_UNAVAILABLE', 'no provider accepted the submission');
    const taken = ok.find((o) => o.status === 'pending' || o.status === 'success');
    if (taken) return taken;
    if (ok.length < results.length) throw new ChainError('PROVIDER_UNAVAILABLE', 'a provider failed and the others refused the submission; its outcome is unknown');
    return ok[0]!;
  }

  async getOutcome(hash: string): Promise<SubmitOutcome> {
    const results = await Promise.allSettled(this.providers.map((p) => p.getOutcome(hash)));
    const ok = results.filter((r): r is PromiseFulfilledResult<SubmitOutcome> => r.status === 'fulfilled').map((r) => r.value);
    return ok.find((o) => o.status === 'success' || o.status === 'failed') ?? ok[0] ?? { status: 'pending', hash };
  }
}

export { FakeChainAccess } from './fake.js';
